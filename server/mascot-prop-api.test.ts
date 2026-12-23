// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H63 avatar props, on a booted server (the real PATCH /api/bots/:id, roster, team export and import routes).
//  W1  the owner picks a prop: it is saved on the bot, served on the roster, and None takes it off again.
//      An id outside the fixed list is refused.
//  W4  a team file from a newer version names a prop this one does not know: the import succeeds and the bot has no prop.
//  W5  export then import keeps the prop.
//  W4L the same with an id longer than the field's old 40-character cap, in a team file and in a package: still imported, no prop.
import { expect, it } from "vitest";
import { MASCOT_PROP_IDS } from "../shared/mascot-props.ts";
import { desktopApi } from "./testing/index-harness.ts";

type WireBot = { id: string; name: string; mascotProp?: string | null; hidden?: boolean };
const roster = async (): Promise<WireBot[]> => (await desktopApi("GET", "/api/bots?messages=0")).body.bots;

it("W1 saves the picked prop on the bot, serves it on the roster, takes it off with None, and refuses an unknown id", async () => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot as WireBot;
  for (const prop of MASCOT_PROP_IDS) {
    const saved = await desktopApi("PATCH", `/api/bots/${bot.id}`, { mascotProp: prop });
    expect(saved.status, prop).toBe(200);
    expect(saved.body.bot.mascotProp, prop).toBe(prop);
    expect((await roster()).find((row) => row.id === bot.id)?.mascotProp, prop).toBe(prop);
  }
  const refused = await desktopApi("PATCH", `/api/bots/${bot.id}`, { mascotProp: "jetpack" });
  expect(refused.status).toBe(400);
  expect(refused.body.error).toMatch(/^mascotProp must be/);
  expect((await roster()).find((row) => row.id === bot.id)?.mascotProp).toBe("crown");
  const cleared = await desktopApi("PATCH", `/api/bots/${bot.id}`, { mascotProp: null });
  expect(cleared.status).toBe(200);
  expect(cleared.body.bot.mascotProp).toBeNull();
  expect((await roster()).find((row) => row.id === bot.id)?.mascotProp).toBeNull();
  await desktopApi("DELETE", `/api/bots/${bot.id}`);
});

it("W5 export then import keeps the prop; W4 an unknown prop id in an imported file draws no prop and fails nothing", async () => {
  const bot = (await desktopApi("POST", "/api/bots")).body.bot as WireBot;
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { name: "Prop Wearer", mascotProp: "headset" })).status).toBe(200);
  const exported = await desktopApi("POST", "/api/teams/export", { name: "Prop Team" });
  expect(exported.status).toBe(200);
  const member = exported.body.team.members.find((row: { name: string }) => row.name === "Prop Wearer");
  expect(member.appearance.mascotProp).toBe("headset");

  const imported = await desktopApi("POST", "/api/teams/import", exported.body);
  expect(imported.status).toBe(201);
  const copy = (imported.body.bots as WireBot[]).find((row) => row.name.startsWith("Prop Wearer "));
  expect(copy?.mascotProp).toBe("headset");
  expect((await roster()).find((row) => row.id === copy!.id)?.mascotProp).toBe("headset");

  const newer = structuredClone(exported.body);
  newer.team.members = [{ ...member, key: "newer-prop", name: "Newer Prop", appearance: { ...member.appearance, mascotProp: "jetpack" } }];
  const tolerant = await desktopApi("POST", "/api/teams/import", newer);
  expect(tolerant.status).toBe(201);
  const stranger = (tolerant.body.bots as WireBot[])[0]!;
  expect(stranger.name).toMatch(/^Newer Prop/);
  expect(stranger.mascotProp).toBeNull();
  expect((await roster()).find((row) => row.id === stranger.id)?.mascotProp).toBeNull();

  for (const id of [bot.id, copy!.id, stranger.id]) await desktopApi("DELETE", `/api/bots/${id}`);
});

it("W4L a prop id longer than 40 characters, in a team file or a package, imports the bot with no prop", async () => {
  // A plain lower-case id a newer release might use; ordinary text, so the import guard has nothing to ask about.
  const future = "sunflower-reading-glasses-with-a-golden-chain";
  expect(future.length).toBeGreaterThan(40);
  // The team file is a real export with one member's prop replaced.
  const source = (await desktopApi("POST", "/api/bots")).body.bot as WireBot;
  expect((await desktopApi("PATCH", `/api/bots/${source.id}`, { name: "Future Team Bot" })).status).toBe(200);
  const exported = await desktopApi("POST", "/api/teams/export", { name: "Future Team" });
  expect(exported.status).toBe(200);
  const file = structuredClone(exported.body);
  const member = file.team.members.find((row: { name: string }) => row.name === "Future Team Bot");
  file.team.members = [{ ...member, appearance: { ...member.appearance, mascotProp: future } }];
  const team = await desktopApi("POST", "/api/teams/import", file);
  expect(team.status, JSON.stringify(team.body)).toBe(201);
  const teamBot = (team.body.bots as WireBot[])[0]!;
  expect(teamBot.mascotProp).toBeNull();

  const pkg = await desktopApi("POST", "/api/teams/import", {
    format: "murage.package", version: 1, package: {
      id: "future-props", release: "1.0.0", name: "Future Props", tagline: "Props from later", summary: "Definition only", category: "Community",
      author: { name: "Example" }, license: "MIT", outcomes: ["Props"], setupMinutes: 1, requirements: { apps: [], capabilities: [] },
      agents: [{ key: "future-pkg", name: "Future Package Bot", appearance: { color: "green", mascotProp: future } }],
    },
  });
  expect(pkg.status, JSON.stringify(pkg.body)).toBe(201);
  const pkgBot = (pkg.body.bots as WireBot[])[0]!;
  expect(pkgBot.mascotProp).toBeNull();
  expect((await roster()).filter((row) => row.id === teamBot.id || row.id === pkgBot.id).map((row) => row.mascotProp)).toEqual([null, null]);

  for (const id of [source.id, teamBot.id, pkgBot.id]) await desktopApi("DELETE", `/api/bots/${id}`);
});

// Base-RED control for the import half of W5 (Astra r3 pass 2): W5 above stops at export on a build without props, so this case
// imports a file that already carries a prop and checks the new bot has it.
it("W5b importing a team file whose member wears a prop gives the new bot that prop", async () => {
  const source = (await desktopApi("POST", "/api/bots")).body.bot as WireBot;
  expect((await desktopApi("PATCH", `/api/bots/${source.id}`, { name: "Carried Prop" })).status).toBe(200);
  const exported = await desktopApi("POST", "/api/teams/export", { name: "Carried Team" });
  expect(exported.status).toBe(200);
  const file = structuredClone(exported.body);
  const member = file.team.members.find((row: { name: string }) => row.name === "Carried Prop");
  file.team.members = [{ ...member, appearance: { ...member.appearance, mascotProp: "bowtie" } }];
  const imported = await desktopApi("POST", "/api/teams/import", file);
  expect(imported.status).toBe(201);
  const copy = (imported.body.bots as WireBot[])[0]!;
  expect(copy.mascotProp).toBe("bowtie");
  expect((await roster()).find((row) => row.id === copy.id)?.mascotProp).toBe("bowtie");
  for (const id of [source.id, copy.id]) await desktopApi("DELETE", `/api/bots/${id}`);
});

