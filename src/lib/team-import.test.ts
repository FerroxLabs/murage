import { describe, expect, it } from "vitest";

import { teamImportPreview } from "./team-import";
import { undoRoomsThenRoutines } from "./team-import-result";

describe("team import preview", () => {
  it.each([1, 2])("previews version %s team files", (version) => {
    const preview = teamImportPreview({
      format: "murage.team",
      version,
      team: {
        name: " Engineering ",
        description: " Ships software ",
        members: [{ name: " Ada ", title: " Tech Lead " }],
        ...(version === 1
          ? { room: { name: "Engineering", bulletin: "", defaultResponder: { kind: "everyone" } } }
          : {}),
      },
    });

    expect(preview).toMatchObject({
      name: "Engineering",
      description: "Ships software",
      members: [{ name: "Ada", title: "Tech Lead" }],
    });
  });

  it("rejects unsupported and empty files", () => {
    expect(() => teamImportPreview({ format: "murage.team", version: 3, team: {} })).toThrow("not supported");
    expect(() =>
      teamImportPreview({ format: "murage.team", version: 2, team: { name: "Empty", members: [] } }),
    ).toThrow("no members");
  });

  it("previews the complete package setup before installation", () => {
    const preview = teamImportPreview({
      format: "murage.package",
      version: 1,
      package: {
        name: "Lead Desk",
        summary: "Find qualified conversations.",
        agents: [
          { key: "scout", name: "Scout", title: "Researcher" },
          { key: "writer", name: "Writer", title: "Outreach" },
        ],
        chiefOfStaff: "scout",
        rooms: [{}],
        playbooks: [{}, {}],
        routines: [{}],
        requirements: {
          apps: [
            { label: "Reddit" },
            { label: "Google Sheets", optional: true },
          ],
        },
      },
    });

    expect(preview).toMatchObject({
      kind: "package",
      name: "Lead Desk",
      chiefOfStaff: "Scout",
      rooms: 1,
      playbooks: 2,
      routines: 1,
      apps: [
        { label: "Reddit", optional: false },
        { label: "Google Sheets", optional: true },
      ],
    });
  });

  it.each(["emberbot", "botmrr"])("previews a portable %s Markdown playbook", (marker) => {
    const preview = teamImportPreview(`---
${marker}: 1
name: Lead Desk
summary: Find qualified conversations.
agents:
  - key: scout
    name: Scout
    title: Researcher
chiefOfStaff: scout
rooms: []
playbooks: []
routines: []
requirements:
  apps:
    - label: Reddit
---

# Lead Desk

## Activation

Create the team.`);

    expect(preview).toMatchObject({
      kind: "package",
      name: "Lead Desk",
      chiefOfStaff: "Scout",
      apps: [{ label: "Reddit", optional: false }],
    });
  });
});

describe("undo of a team import (OLDFOLDERSTUCK-1028)", () => {
  const result = { importedGroupIds: ["room"], importedRoutineIds: ["daily", "weekly"] };
  it("a room the server refuses to delete leaves every routine of the team", async () => {
    const gone: string[] = [];
    await expect(undoRoomsThenRoutines(result, async () => { throw new Error("cannot delete"); }, async id => { gone.push(id); })).rejects.toThrow("cannot delete");
    expect(gone).toEqual([]);
  });
  it("a second Undo after one that stopped half way goes on past what is already gone", async () => {
    const gone: string[] = [], missing = () => Promise.reject(Object.assign(new Error("not found"), { status: 404 }));
    await undoRoomsThenRoutines(result, missing, async id => { if (id === "daily") return missing(); gone.push(id); });
    expect(gone).toEqual(["weekly"]);
  });
  it("otherwise the room and its routines all go", async () => {
    const gone: string[] = [], remove = async (id: string) => { gone.push(id); };
    await undoRoomsThenRoutines(result, remove, remove);
    expect(gone).toEqual(["room", "daily", "weekly"]);
  });
});
