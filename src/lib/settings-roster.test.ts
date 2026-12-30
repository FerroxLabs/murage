// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The one roster of the full Settings page (settings-page-2 DESIGN.md section 7).
import { describe, expect, it } from "vitest";
import { rosterGroups, settingsRoster } from "./settings-roster";
import { browsableBots } from "./settings-shell-bots";

interface Bot { id: string; name: string; hidden?: boolean; sidebarHidden?: boolean; section?: string; pinned?: boolean; chiefOfStaff?: boolean; chiefScope?: "workspace" }
const bot = (name: string, patch: Partial<Bot> = {}): Bot => ({ id: name.toLowerCase(), name, ...patch });
const bots = [
  bot("Wren", { section: "Sales" }), bot("Moss"), bot("Koa", { section: "Operations" }), bot("Jett", { section: "Sales" }),
  bot("Sable", { chiefOfStaff: true, chiefScope: "workspace" }), bot("Bear", { sidebarHidden: true }),
  bot("Old", { hidden: true }), bot("Vale", { section: "Sales", chiefOfStaff: true }),
];
const names = (list: readonly Bot[]) => list.map((item) => item.name);

describe("settingsRoster", () => {
  it("holds exactly the bots browsableBots holds", () => {
    for (const open of [undefined, "moss", "old"]) {
      expect(names(settingsRoster({ bots }, open)).sort()).toEqual(names(browsableBots(bots, open)).sort());
    }
  });

  it("puts bots outside groups first, the Chief at the head, then each group", () => {
    expect(names(settingsRoster({ bots }))).toEqual(["Sable", "Bear", "Moss", "Vale", "Jett", "Wren", "Koa"]);
  });

  it("orders the groups as the owner ordered the sidebar", () => {
    const roster = settingsRoster({ bots, sidebarSectionOrder: ["builtin:bots", "section:Operations", "section:Sales"] });
    expect(names(roster)).toEqual(["Sable", "Bear", "Moss", "Koa", "Vale", "Jett", "Wren"]);
  });

  it("stands the groups as the sidebar does: members on show first, then a group known only by its lead, then the rest", () => {
    const arrived = [
      bot("Vale", { section: "Sales", chiefOfStaff: true }), bot("Pia", { section: "Studio", pinned: true }), bot("Hal", { section: "Archive", sidebarHidden: true }),
      bot("Koa", { section: "Operations" }), bot("Wren", { section: "Sales" }), bot("Lu", { section: "Press", chiefOfStaff: true }),
    ];
    expect(rosterGroups(settingsRoster({ bots: arrived })).groups.map((group) => group.section)).toEqual(["Operations", "Sales", "Press", "Studio", "Archive"]);
  });

  it("keeps a bot hidden from the sidebar, and an archived one only while it is open", () => {
    expect(names(settingsRoster({ bots }))).toContain("Bear");
    expect(names(settingsRoster({ bots }))).not.toContain("Old");
    expect(names(settingsRoster({ bots }, "old"))).toContain("Old");
  });

  it("splits into groups with each group's lead first", () => {
    const { outside, groups } = rosterGroups(settingsRoster({ bots }));
    expect(names(outside)).toEqual(["Sable", "Bear", "Moss"]);
    expect(groups.map((group) => [group.section, names(group.bots)])).toEqual([["Sales", ["Vale", "Jett", "Wren"]], ["Operations", ["Koa"]]]);
  });
});
