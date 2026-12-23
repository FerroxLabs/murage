// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

// A failed room patch inside the importer must leave no empty room behind, on the Library proposal route
// (owner Add on the card) and on the project-import route. Both go through importLibraryPackage.
// The same holds for a bot whose patch fails after it was created: no orphan bot survives a failed team import.
const slug = "room-team";
const entry = {
  slug, name: "Room team", summary: "Two bots and a room", category: "Sales", members: 2,
  manifest: `teams/${slug}/team.emberteam.json`, readme: `teams/${slug}/README.md`, skills: [], requires: { apps: [] }, official: true,
};
const agent = (key: string) => ({ key, name: `Room bot ${key}`, appearance: { color: "green" }, description: "Draft a recap of the conversation." });
const roomPackage = {
  format: "murage.package", version: 1,
  package: {
    id: slug, name: entry.name, release: "1.0.0", tagline: "Two bots", summary: entry.summary, category: entry.category,
    author: { name: "Example" }, license: "MIT", outcomes: ["Draft follow-up notes"], setupMinutes: 2, requirements: { apps: [], capabilities: [] },
    agents: [agent("a"), agent("b")],
    rooms: [{ key: "r", name: "Rollback room", members: ["a", "b"], defaultResponder: { kind: "everyone" } }],
  },
};

// The same team with a routine on bot a: a fault after the routine exists reaches the routine rollback.
const routineSlug = "routine-team";
const routineEntry = { ...entry, slug: routineSlug, name: "Routine team", manifest: `teams/${routineSlug}/team.emberteam.json`, readme: `teams/${routineSlug}/README.md` };
const dailyRoutine = { key: "daily", name: "Daily recap", agent: "a", prompt: "Draft a recap of the day.", runOn: "ember", schedule: { type: "daily", time: "09:00", weekdays: [1] }, durationMinutes: 15, enabledAfterInstall: false };
const routinePackage = { ...roomPackage, package: { ...roomPackage.package, id: routineSlug, name: routineEntry.name, routines: [dailyRoutine] } };

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
let model: string;
async function api(method: string, path: string, body?: unknown, headers = desktop) {
  const res = await fetch(fixture.info.url + path, {
    method, headers: { ...headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
}
const world = async () => {
  const { bots, groups } = (await api("GET", "/api/bots?messages=0")).body;
  return { bots: bots.map((bot: any) => bot.id).sort(), groups: groups.map((group: any) => group.id).sort(), names: groups.map((group: any) => group.name) };
};
const faultFile = () => join(fixture.info.dataDir, "fixture-room-fault.json");
const faultHit = () => join(fixture.info.dataDir, "fixture-room-fault.hit");
const release = () => { for (const file of [faultFile(), faultHit()]) if (existsSync(file)) unlinkSync(file); };
const arm = (...points: Array<"room" | "project" | "bot" | "roomDelete" | "botDelete" | "roomDeleteAfterWrite" | "routines" | "routineRemove">) => writeFileSync(faultFile(), JSON.stringify({ points }));
// What is on disk, not what the server holds in memory: a room the owner can still see after a restart.
const diskRooms = () => (JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as Array<{ id: string; name: string }>);
const outcomeFor = (requestId: string) => {
  const file = join(fixture.info.dataDir, "library-proposals", `${requestId}.outcome.json`);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
};
// Waits for the outcome without asserting, so a missing outcome fails at the caller's own expect line.
const settledOutcome = async (requestId: string) => {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline && !outcomeFor(requestId);) await new Promise(done => setTimeout(done, 100));
  return outcomeFor(requestId);
};
const routineList = async () => (await api("GET", "/api/routines")).body.routines as Array<{ id: string; botId: string; name: string }>;

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: `
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
    process.env.FAKE_CLAUDE_MODE = "hang";
    const { existsSync, mkdirSync, readFileSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const root = process.env.MURAGE_DATA_DIR;
    process.env.MURAGE_LIBRARY_DIR = join(root, "fixture-library");
    mkdirSync(join(process.env.MURAGE_LIBRARY_DIR, "packages"), { recursive: true });
    mkdirSync(join(root, "team-library"), { recursive: true });
    writeFileSync(join(process.env.MURAGE_LIBRARY_DIR, "catalog.json"), ${JSON.stringify(JSON.stringify({ format: "murage.catalog", version: 1, teams: [entry, routineEntry] }))});
    writeFileSync(join(process.env.MURAGE_LIBRARY_DIR, "packages", "${slug}.json"), ${JSON.stringify(JSON.stringify(roomPackage))});
    writeFileSync(join(process.env.MURAGE_LIBRARY_DIR, "packages", "${routineSlug}.json"), ${JSON.stringify(JSON.stringify(routinePackage))});
    const faultFile = join(root, "fixture-room-fault.json");
    globalThis[Symbol.for("murage.fixture.roomPatch")] = point => {
      if (!existsSync(faultFile) || !JSON.parse(readFileSync(faultFile, "utf8")).points.includes(point)) return; /* a bot delete fails once only */ if (point === "botDelete") writeFileSync(faultFile, JSON.stringify({ points: JSON.parse(readFileSync(faultFile, "utf8")).points.filter(p => p !== point) }));
      writeFileSync(join(root, "fixture-room-fault.hit"), point);
      throw new Error("fixture room patch fault");
    };
    const { registerHooks } = await import("node:module");
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith("/server/index.ts") && !url.endsWith("/server/store.ts") && !url.endsWith("/server/routines.ts")) return loaded;
      let source = String(loaded.source);
      if (url.endsWith("/server/routines.ts")) {
        // the routine remove the rollback calls fails (disk), every time while armed
        const head = '  remove(id: string, request?: RoutineRequestCommitFor<"delete">, inCommit?: () => void): boolean {';
        const at = source.indexOf(head);
        if (at < 0) throw new Error("Routine remove seam moved");
        return { ...loaded, source: source.slice(0, at + head.length) + ' globalThis[Symbol.for("murage.fixture.roomPatch")]("routineRemove");' + source.slice(at + head.length) };
      }
      if (url.endsWith("/server/store.ts")) {
        // the groups.json write inside deleteGroup fails (disk), after the registry already dropped the room
        const begin = source.indexOf("  deleteGroup(id: string): boolean {");
        const at = source.indexOf("this.saveGroups();", begin);
        if (begin < 0 || at < 0) throw new Error("Room delete seam moved");
        source = source.slice(0, at) + 'globalThis[Symbol.for("murage.fixture.roomPatch")]("roomDelete"); ' + source.slice(at); /* and a step right after the groups.json write in deleteGroup */ const afterAt = source.indexOf("this.saveGroups();", begin) + "this.saveGroups();".length; source = source.slice(0, afterAt) + ' globalThis[Symbol.for("murage.fixture.roomPatch")]("roomDeleteAfterWrite");' + source.slice(afterAt); /* and the bots.json write inside deleteBot (that bot stays, deleteBot throws) */ const botBegin = source.indexOf("  deleteBot(id: string, options"), botAt = source.indexOf("this.saveBots(nextBots);", botBegin); if (botBegin < 0 || botAt < 0) throw new Error("Bot delete seam moved"); return { ...loaded, source: source.slice(0, botAt) + 'globalThis[Symbol.for("murage.fixture.roomPatch")]("botDelete"); ' + source.slice(botAt) };
      }
      const begin = source.indexOf("async function importLibraryPackage(");
      const seam = (text, point) => {
        const at = source.indexOf(text, begin);
        if (begin < 0 || at < 0) throw new Error("Room patch seam moved: " + point);
        source = source.slice(0, at) + 'globalThis[Symbol.for("murage.fixture.roomPatch")]("' + point + '"); ' + source.slice(at);
      };
      seam("created = store.patchGroup(created.id, {", "room");
      seam("group = store.patchGroup(group.id, { cwd: projectCwd })", "project");
      seam("store.patchBot(created.id, {", "bot");
      seam("if (pkg?.chiefOfStaff && !roleAwarePackage) {\\n      store.setChiefOfStaff(", "routines"); // the package's routines already exist
      return { ...loaded, source };
    } });
  ` });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: { instanceId: string }) => instance.instanceId === "verification").models.options[0].id;
}, 60_000);
afterAll(async () => { release(); await fixture?.close(); });

// The proposer bot asks for the room team; the owner taps Allow on the card with the given faults armed.
async function ownerAdd(name: string, faults: Parameters<typeof arm>, check: (requestId: string, before: Awaited<ReturnType<typeof world>>, threadId: string) => Promise<void>, team = { slug, query: "room team" }) {
  const { body } = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
  const bot = body.bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: "off", composio: false, autoReview: "off" });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${name}` })).status).toBe(202);
  let token: string | undefined;
  let pid = 0;
  await expect.poll(() => {
    try {
      const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
      token = JSON.stringify(dump.prompt).includes(name) ? dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN : undefined;
      pid = token ? dump.pid : 0;
      return Boolean(pid);
    } catch { return false; }
  }, { timeout: 20_000 }).toBe(true);
  const tool = (method: string, path: string, payload?: unknown) => api(method, path, payload, { authorization: `Bearer ${token}` });
  try {
    const revision = (await tool("POST", "/api/internal/library/search", { query: team.query })).body?.entries?.find((item: any) => item.slug === team.slug)?.revision;
    const proposal = await tool("POST", "/api/internal/library-proposals", { slug: team.slug, revision });
    expect(proposal.body?.kind).toBe("card");
    const before = await world();
    arm(...faults);
    const row = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).find(message => message.card?.libraryAdd);
    const tapped = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: `p.${row.id}`, action: "allow" });
    expect(tapped.status).toBe(200);
    await check(proposal.body.requestId, before, bot.threadId);
  } finally {
    release();
    writeFileSync(join(fixture.fixtureFinishGateDir, String(pid)), "finish");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  }
}
const cardOf = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).find(message => message.card?.libraryAdd);

it("a room patch that throws during an owner Add leaves no bots and no empty room, and the card says nothing was added", async () => {
  const { body } = await api("POST", "/api/bots", { name: "Room proposer", modelSelection: { instanceId: "verification", model } });
  const bot = body.bot as { id: string; threadId: string };
  await api("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: "off", composio: false, autoReview: "off" });
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_hold_authority__ Room proposer" })).status).toBe(202);
  let token: string | undefined;
  let pid = 0;
  await expect.poll(() => {
    try {
      const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
      token = JSON.stringify(dump.prompt).includes("Room proposer") ? dump.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN : undefined;
      pid = token ? dump.pid : 0;
      return Boolean(pid);
    } catch { return false; }
  }, { timeout: 20_000 }).toBe(true);
  const tool = (method: string, path: string, payload?: unknown) => api(method, path, payload, { authorization: `Bearer ${token}` });
  try {
    const revision = (await tool("POST", "/api/internal/library/search", { query: "room team" })).body?.entries?.find((item: any) => item.slug === slug)?.revision;
    const proposal = await tool("POST", "/api/internal/library-proposals", { slug, revision });
    expect(proposal.body?.kind).toBe("card");
    const before = await world();
    arm("room");
    const row = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).find(message => message.card?.libraryAdd);
    const tapped = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: `p.${row.id}`, action: "allow" });
    expect(tapped.status).toBe(200);
    await expect.poll(() => outcomeFor(proposal.body.requestId)).toMatchObject({ outcome: "failed", reason: "import-error" });
    expect(existsSync(faultHit())).toBe(true);
    const after = await world();
    expect(after.groups).toEqual(before.groups);
    expect(after.names).not.toContain("Rollback room");
    expect(after.bots).toEqual(before.bots);
    const card = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).find(message => message.card?.libraryAdd);
    expect(card.card.held).toBe("Not added: adding it failed. Nothing was added.");
  } finally {
    release();
    writeFileSync(join(fixture.fixtureFinishGateDir, String(pid)), "finish");
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  }
}, 60_000);

it("a project-import room whose folder patch throws leaves no bots and no empty room", async () => {
  expect((await api("POST", "/api/bots", { name: "Importer", title: "Lead", description: "Plans", color: "purple" })).status).toBe(201);
  const exported = await api("POST", "/api/teams/export", { name: "Rollback Team" });
  expect(exported.status).toBe(200);
  const project = join(tmpdir(), `room-rollback-${process.pid}`);
  mkdirSync(join(project, ".git"), { recursive: true });
  try {
    const before = await world();
    arm("project");
    const failed = await api("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(project)}`, exported.body);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect(existsSync(faultHit())).toBe(true);
    expect(await world()).toEqual(before);
    release();
    const ok = await api("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(project)}`, exported.body);
    expect(ok.status).toBe(201);
  } finally { release(); }
}, 60_000);

it("a team import whose bot patch throws after the bot was created leaves no orphan bot", async () => {
  expect((await api("POST", "/api/bots", { name: "Exporter", title: "Lead", description: "Plans", color: "blue" })).status).toBe(201);
  const exported = await api("POST", "/api/teams/export", { name: "Bot Rollback Team" });
  expect(exported.status).toBe(200);
  try {
    const before = await world();
    arm("bot");
    const failed = await api("POST", "/api/teams/import?mode=add", exported.body);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    expect(existsSync(faultHit())).toBe(true);
    expect(await world()).toEqual(before);
    release();
    const ok = await api("POST", "/api/teams/import?mode=add", exported.body);
    expect(ok.status).toBe(201);
  } finally { release(); }
}, 60_000);

// ASTRA q1024-sweep2 89a38b12f5 / d875ea8ac0 High: the rollback's own room delete can fail on disk. The room must then stay
// in memory exactly as on disk (never gone from the app while groups.json still has it), the card must name it instead of
// "Nothing was added", and the import route must still answer the failure.
it("a room rollback whose groups.json write fails keeps memory equal to disk and the card names the room it could not remove", async () => {
  await ownerAdd("Room keeper", ["room", "roomDelete"], async (requestId, before, threadId) => {
    expect(await settledOutcome(requestId)).toMatchObject({ outcome: "failed", reason: "import-error" });
    const after = await world();
    expect(after.groups.slice().sort()).toEqual(diskRooms().map(room => room.id).sort());
    const card = await cardOf(threadId);
    expect(card.card.held).not.toContain("Nothing was added");
    expect(card.card.held).toContain("Rollback room");
    // what is left is only the room it could not remove and its own members, nothing else
    const leftRooms = after.groups.filter((id: string) => !before.groups.includes(id));
    expect(leftRooms.length).toBe(1);
    const keptRoom = ((await api("GET", "/api/bots?messages=0")).body.groups as any[]).find(group => group.id === leftRooms[0]);
    expect(after.bots.filter((id: string) => !before.bots.includes(id)).sort()).toEqual(keptRoom.memberIds.slice().sort());
    expect(card.card.held).toContain("Room bot a");
  });
  // tidy for the rows after: the disk works again
  const left = diskRooms().find(room => room.name === "Rollback room");
  if (left) await api("DELETE", `/api/groups/${left.id}`);
}, 60_000);

it("a project-import room whose rollback delete fails on disk keeps memory equal to disk and the import still fails", async () => {
  expect((await api("POST", "/api/bots", { name: "Keeper lead", title: "Lead", description: "Plans", color: "purple" })).status).toBe(201);
  const exported = await api("POST", "/api/teams/export", { name: "Keeper Team" });
  expect(exported.status).toBe(200);
  const project = join(tmpdir(), `room-keeper-${process.pid}`);
  mkdirSync(join(project, ".git"), { recursive: true });
  try {
    const before = await world();
    arm("project", "roomDelete");
    const failed = await api("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(project)}`, exported.body);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    const after = await world();
    expect(after.groups.slice().sort()).toEqual(diskRooms().map(room => room.id).sort());
    expect(after.groups.filter((id: string) => !before.groups.includes(id)).length).toBe(1);
    // the room is alive, so no deletion proof for it or its conversation stays behind (boot repair honours that proof)
    const keptRoom = ((await api("GET", "/api/bots?messages=0")).body.groups as any[]).find(group => !before.groups.includes(group.id));
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try {
      const proof = db.prepare("SELECT thread_id FROM owner_deleted_threads WHERE thread_id IN (?, ?)").all(`group:${keptRoom.id}`, keptRoom.threadId);
      expect(proof).toEqual([]);
    } finally { db.close(); }
  } finally { release(); }
}, 60_000);

it("a team import whose room rollback delete fails still removes the bot that is not in that room", async () => {
  const outside = { ...roomPackage, package: { ...roomPackage.package, id: "outside-team", name: "Outside team", agents: [agent("a"), agent("b"), agent("c")] } };
  const before = await world();
  try {
    arm("room", "roomDelete");
    const failed = await api("POST", "/api/teams/import?mode=add", outside);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    const after = await world();
    expect(after.groups.slice().sort()).toEqual(diskRooms().map(room => room.id).sort());
    const added = after.bots.filter((id: string) => !before.bots.includes(id));
    const { groups } = (await api("GET", "/api/bots?messages=0")).body;
    const kept = groups.find((group: any) => !before.groups.includes(group.id));
    expect(kept?.name).toBe("Rollback room");
    // only the two members of the room it could not remove are left; bot c, outside that room, is rolled back
    expect(added.slice().sort()).toEqual(kept.memberIds.slice().sort());
    expect(added.length).toBe(2);
  } finally { release(); }
}, 60_000);

it("a team import rollback whose first bot delete fails on disk still removes the other bots and the room", async () => {
  const three = { ...roomPackage, package: { ...roomPackage.package, id: "three-team", name: "Three team", agents: [agent("a"), agent("b"), agent("c")] } };
  const before = await world();
  try {
    arm("room", "botDelete");
    const failed = await api("POST", "/api/teams/import?mode=add", three);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    const after = await world();
    expect(after.groups).toEqual(before.groups);
    // exactly the one bot whose delete failed is left; the loop did not stop at it
    expect(after.bots.filter((id: string) => !before.bots.includes(id)).length).toBe(1);
  } finally { release(); }
}, 60_000);

it("a project-import room whose rollback delete throws after groups.json was written stays deleted in memory too", async () => {
  expect((await api("POST", "/api/bots", { name: "After lead", title: "Lead", description: "Plans", color: "purple" })).status).toBe(201);
  const exported = await api("POST", "/api/teams/export", { name: "After Team" });
  const project = join(tmpdir(), `room-after-${process.pid}`);
  mkdirSync(join(project, ".git"), { recursive: true });
  try {
    const before = await world();
    arm("project", "roomDeleteAfterWrite");
    expect((await api("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(project)}`, exported.body)).status).toBeGreaterThanOrEqual(400);
    const after = await world();
    // the write landed: the room is gone from disk, so it must be gone from the app as well (not back after a restart)
    expect(after.groups.slice().sort()).toEqual(diskRooms().map(room => room.id).sort());
    expect(after.groups).toEqual(before.groups);
    expect(after.bots).toEqual(before.bots); // the room is gone, so its members are not kept for it either
  } finally { release(); }
}, 60_000);

// OPUS/ASTRA q1024-sweep2 1c662e202f High: a routine the rollback cannot remove. Its bot is kept with it (never an orphan
// routine whose bot is gone), everything else is still rolled back, and the Library card names the bot it kept.
it("a team import whose routine rollback remove fails keeps that routine's bot and still removes the rest", async () => {
  const named = (key: string) => ({ ...agent(key), name: `Routine bot ${key}` });
  const doc = { ...routinePackage, package: { ...routinePackage.package, id: "routine-import", name: "Routine import", agents: [named("a"), named("b")] } };
  const before = await world();
  const routinesBefore = (await routineList()).map(routine => routine.id);
  try {
    arm("routines", "routineRemove");
    const failed = await api("POST", "/api/teams/import?mode=add", doc);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    const after = await world();
    const left = (await routineList()).filter(routine => !routinesBefore.includes(routine.id));
    expect(left.map(routine => routine.name)).toEqual(["Daily recap"]);
    // no orphan routine: the bot that owns the routine it could not remove is still there
    expect(after.bots).toContain(left[0].botId);
    // and only that bot: bot b and the room are rolled back
    expect(after.bots.filter((id: string) => !before.bots.includes(id))).toEqual([left[0].botId]);
    expect(after.groups).toEqual(before.groups);
  } finally { release(); }
}, 60_000);

it("a Library Add whose routine rollback remove fails names the bot it kept on the card, never Nothing was added", async () => {
  const routinesBefore = (await routineList()).map(routine => routine.id);
  await ownerAdd("Routine keeper", ["routines", "routineRemove"], async (requestId, before, threadId) => {
    expect(await settledOutcome(requestId)).toMatchObject({ outcome: "failed", reason: "import-error" });
    const after = await world();
    const left = (await routineList()).filter(routine => !routinesBefore.includes(routine.id));
    expect(left.map(routine => routine.name)).toEqual(["Daily recap"]);
    expect(after.bots).toContain(left[0].botId);
    expect(after.bots.filter((id: string) => !before.bots.includes(id))).toEqual([left[0].botId]);
    const card = await cardOf(threadId);
    expect(card.card.held).not.toContain("Nothing was added");
    expect(card.card.held).toContain("Room bot a");
    expect(after.groups).toEqual(before.groups);
  }, { slug: routineSlug, query: "routine team" });
}, 60_000);

for (const route of ["owner Add", "team import", "project import", "channel delete"]) {
  it(`W12 unreadable set-aside during ${route} keeps the room and its deletion proof unchanged`, async () => {
    const place = join(fixture.info.dataDir, "memory-set-aside.db");
    const broken = Buffer.alloc(8192, 0x5a);
    const proofs = () => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { return db.prepare("SELECT * FROM owner_deleted_threads ORDER BY thread_id").all(); }
      finally { db.close(); }
    };
    const before = await world(), records = proofs();
    writeFileSync(place, broken, { flag: "wx" });
    try {
      if (route === "owner Add") {
        await ownerAdd("Room rollback", ["room"], async requestId => {
          expect(await settledOutcome(requestId)).toMatchObject({ outcome: "failed", reason: "import-error" });
          expect(readFileSync(faultHit(), "utf8")).toBe("room");
        });
      } else if (route === "channel delete") {
        const { body: { bot } } = await api("POST", "/api/bots", { name: "Room member" });
        const { body: { group } } = await api("POST", "/api/groups", { name: "Routine room", memberIds: [bot.id],
          setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
        const created = await api("POST", "/api/routines", { botId: bot.id, groupId: group.id, target: "room-goal",
          name: "Room check", prompt: "Check the room", enabled: true, schedule: { type: "once", at: Date.now() + 86_400_000 } });
        expect(created.body.routine?.enabled).toBe(true);
        const answer = await api("DELETE", `/api/groups/${group.id}`);
        const routines = (await api("GET", "/api/routines")).body.routines;
        expect({ refused: answer.status >= 400, enabled: routines.find((r: any) => r.id === created.body.routine.id)?.enabled },
          "a refused channel deletion must not disable its routine").toEqual({ refused: true, enabled: true });
      } else {
        const project = route === "project import";
        const cwd = join(tmpdir(), `room-rollback-${process.pid}`);
        let payload = roomPackage;
        if (project) {
          mkdirSync(join(cwd, ".git"), { recursive: true });
          expect((await api("POST", "/api/bots", { name: "Import lead" })).status).toBe(201);
          const exported = await api("POST", "/api/teams/export", { name: "Rollback project" });
          expect(exported.status).toBe(200);
          payload = exported.body;
        }
        arm(project ? "project" : "room");
        const mode = project ? `project&cwd=${encodeURIComponent(cwd)}` : "add";
        expect((await api("POST", `/api/teams/import?mode=${mode}`, payload)).status).toBeGreaterThanOrEqual(400);
        expect(readFileSync(faultHit(), "utf8")).toBe(project ? "project" : "room");
      }
      const after = await world();
      const rooms = diskRooms().filter(room => !before.groups.includes(room.id));
      expect({ proofs: proofs(), rooms: rooms.length }, "no room deletion recorded or published").toEqual({ proofs: records, rooms: 1 });
      expect(after.groups).toContain(rooms[0].id);
      const group = (await api("GET", "/api/bots?messages=0")).body.groups.find((room: any) => room.id === rooms[0].id);
      expect(group.memberIds.length).toBeGreaterThan(0);
      expect(after.bots).toEqual(expect.arrayContaining(group.memberIds));
      expect(readFileSync(place)).toEqual(broken);
    } finally {
      release();
      unlinkSync(place);
    }
  }, 60_000);
}
