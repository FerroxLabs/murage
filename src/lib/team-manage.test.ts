// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from "vitest";
import { asAnswer, fromAnswer } from "@/state/answer-tag";

import {
  removeTeam,
  teamDeleteChoicesReview,
  renameSidebarLayout,
  teamCandidateDetail,
  teamDeleteSummary,
  teamMembersChange,
  teamChangePatches,
  teamRenameProblem,
  type TeamView,
} from "./team-manage";

const team: TeamView = {
  name: "Operations",
  revision: "r".repeat(64),
  leadId: "ava",
  members: [
    { id: "ava", name: "Ava", lead: true, chief: false, archived: false, accessRevision: 0, choices: { saved: false, mode: "unrestricted", allowWrites: true, apps: [] } },
    { id: "ben", name: "Ben", lead: false, chief: false, archived: false, accessRevision: 2, choices: { saved: true, mode: "restricted", allowWrites: false, apps: ["mail", "calendar"] } },
    { id: "old", name: "Old", lead: false, chief: false, archived: true, accessRevision: 1, choices: { saved: true, mode: "restricted", allowWrites: false, apps: [] } },
  ],
  channels: [{ id: "ch", name: "Operations", archived: false }],
  hasInstructions: true,
};

describe("teamRenameProblem", () => {
  it("says what is wrong in plain words, and nothing when the name is fine", () => {
    expect(teamRenameProblem("", "Operations", [])).toBe("Give the team a name.");
    expect(teamRenameProblem("Operations", "Operations", [])).toBe("That is already its name.");
    expect(teamRenameProblem("pinned", "Operations", [])).toMatch(/already a heading/);
    expect(teamRenameProblem("sales", "Operations", ["Operations", "Sales"])).toBe(
      "There is already a team called Sales. Choose another name.",
    );
    expect(teamRenameProblem("x".repeat(61), "Operations", [])).toMatch(/up to 60/);
    expect(teamRenameProblem("OPERATIONS", "Operations", ["Operations"])).toBeNull();
    expect(teamRenameProblem("Ops", "Operations", ["Operations", "Sales"])).toBeNull();
  });
});

describe("teamMembersChange", () => {
  it("sends only what changed, and nothing when nothing did", () => {
    expect(teamMembersChange(team, new Set(["ava", "ben"]), "ava")).toBeNull();
    expect(teamMembersChange(team, new Set(["ava", "cal"]), "ava")).toEqual({ add: ["cal"], remove: ["ben"] });
    expect(teamMembersChange(team, new Set(["ava", "ben"]), "ben")).toEqual({ leadId: "ben" });
    expect(teamMembersChange(team, new Set(["ava", "ben"]), "")).toEqual({ leadId: null });
  });

  it("never removes archived members the list does not show", () => {
    expect(teamMembersChange(team, new Set(["ava"]), "ava")).toEqual({ remove: ["ben"] });
  });

  it("a lead who is no longer ticked is no lead", () => {
    expect(teamMembersChange(team, new Set(["ben"]), "ava")).toEqual({ remove: ["ava"], leadId: null });
  });
});

describe("teamCandidateDetail", () => {
  it("says where a bot is now and what ticking it does", () => {
    expect(teamCandidateDetail({ section: "Sales", chiefOfStaff: true }, "Operations", true)).toBe(
      "Leads Sales. Moves here and stops leading Sales.",
    );
    expect(teamCandidateDetail({ section: "Sales" }, "Operations", false)).toBe("In Sales now");
    expect(teamCandidateDetail({ section: "Sales" }, "Operations", true)).toBe("In Sales now. Moves to this team.");
    expect(teamCandidateDetail({}, "Operations", false)).toBeUndefined();
    expect(teamCandidateDetail({ section: "Operations" }, "Operations", false)).toBe("Leaves this team when you save");
    expect(teamCandidateDetail({ section: "Operations" }, "Operations", true)).toBeUndefined();
  });
});

describe("teamDeleteSummary", () => {
  it("says what happens to everything, and that nothing is lost", () => {
    expect(teamDeleteSummary(team, "keep")).toEqual([
      "2 bots stay, as bots without a team. Ava stops leading.",
      "1 channel stays, without a team.",
      "Every conversation is kept.",
      "The team instructions are removed.",
    ]);
    expect(teamDeleteSummary({ ...team, members: [team.members[1]], channels: [], leadId: null, hasInstructions: false }, "archive")).toEqual([
      "1 bot is archived. You can restore it from Archived bots.",
      "Every conversation is kept.",
    ]);
  });
});

describe("delete review (SV0-team, F2-team)", () => {
  it("lists every member, archived and empty ones included, with what is cleared or that nothing is lost", () => {
    const rows = teamDeleteChoicesReview(team);
    expect(rows.map((row) => row.id)).toEqual(["ava", "ben", "old"]);
    expect(rows[0].text).toBe("Nothing saved, nothing lost.");
    expect(rows[1].text).toContain("Only mail, calendar");
    expect(rows[2]).toMatchObject({ archived: true });
    expect(rows[2].text).toContain("Only chosen apps, none chosen");
  });
  it("sends each member's reviewed revision, for both choices", async () => {
    for (const choice of ["keep", "archive"] as const) {
      const sent: unknown[] = [];
      await removeTeam(team, choice, async (_path, init) => (sent.push(JSON.parse(String(init?.body))), { changed: {} }));
      expect(sent).toEqual([{ section: "Operations", revision: team.revision, bots: choice, accessRevisions: { ava: 0, ben: 2, old: 1 } }]);
    }
  });
});

describe("renameSidebarLayout", () => {
  it("keeps a renamed team where it was and as open or closed as it was", () => {
    expect(renameSidebarLayout(["builtin:pinned", "section:Operations", "builtin:bots"], ["section:Operations"], "Operations", "Ops")).toEqual({
      order: ["builtin:pinned", "section:Ops", "builtin:bots"],
      collapsed: ["section:Ops"],
    });
    expect(renameSidebarLayout(["builtin:bots"], [], "Operations", "Ops")).toEqual({ order: ["builtin:bots"], collapsed: [] });
  });
});

describe("teamChangePatches", () => {
  const room = { id: "ch", name: "Ops", threadId: "main", memberIds: ["ava"], defaultResponder: { kind: "everyone" as const }, bulletin: "", createdAt: 1 };
  it("turns a cleared team, role or archive mark into undefined so the screen clears it", () => {
    const patches = teamChangePatches({
      bots: [{ id: "ben", section: null, chiefOfStaff: false, chiefScope: null, individual: null, hidden: true }],
      groups: [room],
    });
    expect(patches.bots[0]).toEqual({ id: "ben", patch: { section: undefined, chiefOfStaff: false, chiefScope: undefined, individual: undefined, hidden: true } });
    expect("section" in patches.bots[0].patch).toBe(true);
    expect(patches.groups[0]).toEqual(room);
    expect(patches.groups[0].section).toBeUndefined();
    expect(patches.groups[0].hidden).toBeUndefined();
  });

  it("keeps the whole numbered room and the request time of the rename", () => {
    const group = asAnswer({ ...room, section: "Ops", recordSeq: 5, recordEpoch: "e1" });
    const patches = teamChangePatches({ bots: [], groups: [group] });
    expect(patches.groups[0]).toEqual(group);
    expect(fromAnswer(patches.groups[0])).toEqual(fromAnswer(group));
  });
});

describe("members save (D11)", () => {
  it("toggles one row without touching the others", async () => {
    const { toggledMembers } = await import("./team-manage");
    const picked = new Set(["ava", "ben"]);
    expect([...toggledMembers(picked, "ben")]).toEqual(["ava"]);
    expect([...toggledMembers(picked, "cal")]).toEqual(["ava", "ben", "cal"]);
    expect([...picked]).toEqual(["ava", "ben"]);
  });

  it("says what a save changed instead of a bare \"Members saved.\"", async () => {
    const { teamMembersSavedNote } = await import("./team-manage");
    const names: Record<string, string> = { ava: "Ava", ben: "Ben", cal: "Cal" };
    const nameOf = (id: string) => names[id];
    expect(teamMembersSavedNote({ leadId: "ben" }, nameOf)).toBe("Ben leads the team now.");
    expect(teamMembersSavedNote({ remove: ["ava"], leadId: null }, nameOf)).toBe("Removed Ava. The team has no lead now.");
    expect(teamMembersSavedNote({ add: ["ben", "cal"] }, nameOf)).toBe("Added Ben and Cal.");
    expect(teamMembersSavedNote({}, nameOf)).toBe("Nothing changed.");
    const change = teamMembersChange(team, new Set(["ava"]), "ava")!;
    expect(teamMembersSavedNote(change, nameOf)).toBe("Removed Ben.");
    // Nothing asked for: there is no save to report (Save members is disabled).
    expect(teamMembersChange(team, new Set(["ava", "ben"]), "ava")).toBeNull();
  });
});
