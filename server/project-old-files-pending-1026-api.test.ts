// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1026-proj-core boot and project read, q1026-proj-ui status and settings.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, base: string, headers: Record<string, string>;
const old = "From before the update";
const cases = ["reserved", "later", "boot"] as const;
const ids = new Map<string, string>();
const path = (key: string) => `/api/groups/${ids.get(key)}`;
const root = (key: string) => join(base, key);
const current = (key: string) => join(base, key + "-current");
const groups = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[];
const saved = (key: string) => groups().find(g => g.id === ids.get(key));
const waitFor = async (done: () => boolean) => {
  for (let i = 0; i < 80 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 50));
};
async function api(method: string, route: string, body?: unknown) {
  const response = await fetch(fixture.info.url + route, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${method} ${route} returned ${response.status}`);
  return await response.json() as any;
}
async function desktop() {
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).secret };
}
const offline = new Map<string, unknown>();
const stamps = new Map<string, number>();
const replacement = new Map<string, unknown>();
const finished = new Map<string, unknown>();

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  await desktop();
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "old-desks-")));
  const model = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const botId = (await api("POST", "/api/bots", { name: "Writer", modelSelection: { instanceId: "verification", model } })).bot.id;
  for (const key of [...cases, "empty"]) {
    const room = (await api("POST", "/api/groups", { name: key, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
    ids.set(key, room.id);
    mkdirSync(root(key));
    await api("PATCH", path(key), { channelProject: { goal: key } });
    await api("PATCH", path(key), { cwd: root(key) });
  }
  await fixture.stop();
  // Synthetic 1.0.25 desks. One room crashed after reserving a destination, before making it.
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  const desk = (key: string) => join(fixture.info.dataDir, "workspaces", botId, "threads", "desk-" + key);
  for (const key of cases) {
    bot.tasks.push({ ...bot.tasks[0], threadId: "desk-" + key, title: key, channelProjectDesk: { groupId: ids.get(key) } });
    mkdirSync(desk(key), { recursive: true });
    writeFileSync(join(desk(key), "draft.txt"), "first");
  }
  writeFileSync(botsFile, JSON.stringify(bots));
  const rooms = groups(), reserved = rooms.find(g => g.id === ids.get("reserved"));
  const st = lstatSync(reserved.cwd);
  reserved.projectModel = 2;
  reserved.oldFiles = { root: reserved.cwd, rootId: `${st.dev}:${st.ino}`, name: old, made: false };
  writeFileSync(join(fixture.info.dataDir, "groups.json"), JSON.stringify(rooms));
  for (const key of ["reserved", "empty"]) renameSync(root(key), root(key) + "-away");
  await fixture.restart(); await desktop();
  await waitFor(() => ["empty", "boot", "later"].every(key => saved(key).filesMergedAt != null));
  for (const key of cases) {
    stamps.set(key, saved(key).filesMergedAt);
    mkdirSync(current(key));
    await api("PATCH", path(key), { cwd: current(key) });
  }
  await fixture.stop();
  for (const key of ["later", "boot"]) {
    renameSync(root(key), root(key) + "-away");
    writeFileSync(join(desk(key), "draft.txt"), "changed");
  }
  await fixture.restart(); await desktop();
  await waitFor(() => cases.every(key => saved(key).oldFilesPending));
  const roster = (await api("GET", "/api/bots?view=sidebar")).groups;
  for (const key of cases) {
    const room = saved(key);
    const read = await api("GET", path(key) + "/project");
    offline.set(key, [room.oldFilesPending?.root, roster.find((g: any) => g.id === room.id).oldFilesPending,
      read.oldFilesPending, read.oldFilesAvailable, room.oldFiles.root, room.oldFiles.made, room.filesMergedAt === stamps.get(key)]);
  }
  const empty = await api("GET", path("empty") + "/project");
  offline.set("empty", [saved("empty").oldFilesPending, empty.oldFilesPending, typeof saved("empty").filesMergedAt]);
  await fixture.stop();
  for (const key of cases) mkdirSync(root(key));
  renameSync(root("boot"), root("boot") + "-replacement");
  renameSync(root("boot") + "-away", root("boot"));
  await fixture.restart(); await desktop();
  await waitFor(() => saved("boot").filesMergedAt > stamps.get("boot")!);
  for (const key of ["reserved", "later"]) {
    const read = await api("GET", path(key) + "/project");
    replacement.set(key, [read.oldFilesPending, read.oldFilesAvailable, readdirSync(root(key))]);
    renameSync(root(key), root(key) + "-replacement");
    renameSync(root(key) + "-away", root(key));
    // Repeated opens must not start competing placements or need another boot.
    await Promise.all([1, 2, 3].map(() => api("GET", path(key) + "/project")));
  }
  await waitFor(() => cases.every(key => saved(key).filesMergedAt > (stamps.get(key) ?? -1)));
  for (const key of cases) {
    const room = saved(key);
    const read = await api("GET", path(key) + "/project");
    const drafts = readdirSync(root(key)).sort().map(name => {
      const file = join(root(key), name, "Writer", "draft.txt");
      return [name, existsSync(file) && readFileSync(file, "utf8")];
    });
    finished.set(key, [room.oldFilesPending, read.oldFilesPending, read.oldFilesAvailable, room.filesMergedAt > (stamps.get(key) ?? -1),
      room.oldFiles.root, room.oldFiles.made, drafts, readdirSync(current(key)), readFileSync(join(desk(key), "draft.txt"), "utf8")]);
  }
}, 120_000);
afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

for (const key of cases) {
  it(`W-P04-PENDING ${key} keeps the original destination and retries there`, () => {
    const first = key === "reserved";
    const drafts = [[old, "first"], ...(first ? [] : [[old + " (later changes)", "changed"]])];
    expect({ offline: offline.get(key), empty: offline.get("empty"), replacement: replacement.get(key), finished: finished.get(key) }).toEqual({
      offline: [root(key), true, true, false, root(key), !first, true],
      empty: [undefined, false, "number"],
      replacement: key === "boot" ? undefined : [true, false, []],
      finished: [undefined, false, true, true, root(key), true, drafts, [], first ? "first" : "changed"],
    });
  });
}

it("W-P04-FIRST-OFFLINE changing cwd before the first reservation never redirects the copy", async () => {
  const keys = ["unpinned", "pinned"];
  const botId = (await api("GET", "/api/bots")).bots.find((b: any) => b.name === "Writer").id;
  for (const key of keys) {
    const room = (await api("POST", "/api/groups", { name: key, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
    ids.set(key, room.id);
    mkdirSync(root(key));
    await api("PATCH", path(key), { channelProject: { goal: key } });
    await api("PATCH", path(key), { cwd: root(key) });
  }
  await fixture.stop();
  const rooms = groups();
  delete rooms.find(g => g.id === ids.get("unpinned")).folderId; // 1.0.25 has no folder pin
  writeFileSync(join(fixture.info.dataDir, "groups.json"), JSON.stringify(rooms));
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  for (const key of keys) {
    const threadId = "desk-" + key;
    bot.tasks.push({ ...bot.tasks[0], threadId, title: key, channelProjectDesk: { groupId: ids.get(key) } });
    const desk = join(fixture.info.dataDir, "workspaces", botId, "threads", threadId);
    mkdirSync(desk, { recursive: true });
    writeFileSync(join(desk, "private.txt"), key);
    renameSync(root(key), root(key) + "-away");
    mkdirSync(current(key));
  }
  writeFileSync(botsFile, JSON.stringify(bots));
  await fixture.restart(); await desktop();
  await waitFor(() => keys.every(key => saved(key).oldFilesPending));
  const observations = [];
  for (const key of keys) {
    await api("PATCH", path(key), { cwd: current(key) });
    const read = await api("GET", path(key) + "/project");
    observations.push([saved(key).oldFilesPending?.root, read.oldFilesPending, read.oldFilesAvailable]);
  }
  mkdirSync(root("pinned"));
  await fixture.restart(); await desktop();
  const wrongDrive = await api("GET", path("pinned") + "/project");
  observations.push([wrongDrive.oldFilesAvailable, readdirSync(root("pinned"))]);
  renameSync(root("pinned"), root("pinned") + "-wrong");
  for (const key of keys) {
    renameSync(root(key) + "-away", root(key));
    await api("GET", path(key) + "/project");
  }
  await waitFor(() => saved("pinned").filesMergedAt != null);
  // No drive identity was ever saved for the unpinned folder, so neither open nor boot copies; it waits for the owner to pick that folder again.
  await fixture.restart(); await desktop();
  const waitingRead = await api("GET", path("unpinned") + "/project");
  const waiting = saved("unpinned");
  observations.push([waiting.oldFiles, waiting.oldFilesPending?.root, readdirSync(root("unpinned")), waitingRead.oldFilesAvailable]);
  await api("PATCH", path("unpinned"), { cwd: root("unpinned") });
  await api("GET", path("unpinned") + "/project");
  await waitFor(() => saved("unpinned").filesMergedAt != null);
  for (const key of keys) {
    const file = join(root(key), old, "Writer", "private.txt");
    observations.push([saved(key).oldFiles?.root, saved(key).oldFilesPending, existsSync(file) && readFileSync(file, "utf8"), readdirSync(current(key))]);
  }
  expect(observations).toEqual([
    ...keys.map(key => [root(key), true, false]),
    [false, []],
    [undefined, root("unpinned"), [], false],
    ...keys.map(key => [root(key), undefined, key, []]),
  ]);
}, 90_000);

it("W-P04-PRESCAN a folder change and restart while an earlier project copies never redirects a later project's copy", async () => {
  // Projects are kept newest first, so "slow" copies before the two later ones; 1.0.25 had no folder pin, "loose" keeps none.
  const keys = ["loose", "next", "slow"], later = ["loose", "next"];
  const botId = (await api("GET", "/api/bots")).bots.find((b: any) => b.name === "Writer").id;
  for (const key of keys) {
    const room = (await api("POST", "/api/groups", { name: key, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
    ids.set(key, room.id);
    mkdirSync(root(key));
    await api("PATCH", path(key), { channelProject: { goal: key } });
    await api("PATCH", path(key), { cwd: root(key) });
  }
  await fixture.stop();
  const rooms = groups();
  delete rooms.find(g => g.id === ids.get("loose")).folderId;
  writeFileSync(join(fixture.info.dataDir, "groups.json"), JSON.stringify(rooms));
  // Untrusted too, so boot cannot pin it: its first destination's drive comes only from the drive found there at boot.
  const trustFile = join(fixture.info.dataDir, "folder-trust.json"), trust = JSON.parse(readFileSync(trustFile, "utf8"));
  expect(trust.folders[root("loose")]?.decision).toBe("trust");
  delete trust.folders[root("loose")];
  writeFileSync(trustFile, JSON.stringify(trust));
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  for (const key of keys) {
    const threadId = "desk-" + key;
    bot.tasks.push({ ...bot.tasks[0], threadId, title: key, channelProjectDesk: { groupId: ids.get(key) } });
    const desk = join(fixture.info.dataDir, "workspaces", botId, "threads", threadId);
    mkdirSync(desk, { recursive: true });
    if (key !== "slow") writeFileSync(join(desk, "private.txt"), key);
    else for (let i = 0; i < 10000; i++) writeFileSync(join(desk, `f${i}.txt`), String(i));
  }
  writeFileSync(botsFile, JSON.stringify(bots));
  for (const key of later) mkdirSync(current(key));
  const until = async (done: () => boolean) => { for (let i = 0; i < 6000 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 25)); };
  await fixture.restart(); await desktop();
  await until(() => existsSync(join(root("slow"), old, "Writer", "f0.txt")));
  const copying = keys.map(key => saved(key).filesMergedAt);
  for (const key of later) await api("PATCH", path(key), { cwd: current(key) });
  const gone = new Promise(resolve => fixture.child.once("exit", resolve));
  fixture.child.kill("SIGKILL"); // a crash, not a graceful close
  await gone;
  copying.push(...keys.map(key => saved(key).filesMergedAt));
  await fixture.restart(); await desktop();
  await until(() => keys.every(key => saved(key).filesMergedAt != null));
  const placed = later.map(key => {
    const file = join(root(key), old, "Writer", "private.txt");
    return [saved(key).oldFiles?.root, existsSync(file) && readFileSync(file, "utf8"), readdirSync(current(key))];
  });
  expect([copying, placed]).toEqual([Array(6).fill(undefined), later.map(key => [root(key), key, []])]);
}, 300_000);

it("W-P04-ENDED a project ended while an earlier project copies gets no copy", async () => {
  // Newest first: "busy" copies before "ends", which the owner ends (back to a channel) meanwhile.
  const keys = ["ends", "busy"];
  const botId = (await api("GET", "/api/bots")).bots.find((b: any) => b.name === "Writer").id;
  for (const key of keys) {
    const room = (await api("POST", "/api/groups", { name: key, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
    ids.set(key, room.id);
    mkdirSync(root(key));
    await api("PATCH", path(key), { channelProject: { goal: key } });
    await api("PATCH", path(key), { cwd: root(key) });
  }
  await fixture.stop();
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  for (const key of keys) {
    const threadId = "desk-" + key;
    bot.tasks.push({ ...bot.tasks[0], threadId, title: key, channelProjectDesk: { groupId: ids.get(key) } });
    const desk = join(fixture.info.dataDir, "workspaces", botId, "threads", threadId);
    mkdirSync(desk, { recursive: true });
    if (key === "ends") writeFileSync(join(desk, "private.txt"), key);
    else for (let i = 0; i < 10000; i++) writeFileSync(join(desk, `f${i}.txt`), String(i));
  }
  writeFileSync(botsFile, JSON.stringify(bots));
  const until = async (done: () => boolean) => { for (let i = 0; i < 6000 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 25)); };
  await fixture.restart(); await desktop();
  await until(() => existsSync(join(root("busy"), old, "Writer", "f0.txt")));
  await api("PATCH", path("ends"), { channelProject: null });
  const copying = saved("busy").filesMergedAt;
  await until(() => saved("busy").filesMergedAt != null);
  await new Promise(resolve => setTimeout(resolve, 500));
  expect([copying, typeof saved("busy").filesMergedAt, existsSync(join(root("ends"), old)), saved("ends").filesMergedAt])
    .toEqual([undefined, "number", false, undefined]);
}, 300_000);
