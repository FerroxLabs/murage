// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1026-proj-core boot and project read, q1026-proj-ui status and settings.
// arb-p04-r2 High 1 (MAIN-RULING :28073): a 1.0.25 New project keeps its folder in work_roots only, with no project folder (cwd). Its old desk
// files wait, nothing is made anywhere, and once the owner sets the project folder the copy lands there, never in the work root.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, base: string, headers: Record<string, string>;
const old = "From before the update";
const groups = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[];
const waitFor = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 50));
};
async function api(method: string, route: string, body?: unknown) {
  const response = await fetch(fixture.info.url + route, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${method} ${route} returned ${response.status}`);
  return await response.json() as any;
}
async function desktop() {
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).secret };
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  await desktop();
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "rootless-desks-")));
}, 120_000);
afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

it("W-P04-ROOTLESS a 1.0.25 project with only a work root waits, then copies into the folder the owner sets", async () => {
  const workRoot = join(base, "work-root"), picked = join(base, "picked");
  mkdirSync(workRoot); mkdirSync(picked);
  const model = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const botId = (await api("POST", "/api/bots", { name: "Writer", modelSelection: { instanceId: "verification", model } })).bot.id;
  // The New project route, as in 1.0.25: the chosen folder goes to work_roots and the room has no cwd (685e4130ed project-new.ts:208-214,235-237).
  const groupId = (await api("POST", "/api/projects", { clientId: "rootless-legacy", purpose: "Notes", mode: "bots", members: [botId], leadBotId: botId, folder: workRoot })).group.id;
  const saved = () => groups().find(g => g.id === groupId);
  await fixture.stop();
  // 1.0.25 never wrote projectModel or a folder pin, and has no update entry for the project.
  const rooms = groups(), room = rooms.find(g => g.id === groupId);
  delete room.projectModel; delete room.folderId;
  writeFileSync(join(fixture.info.dataDir, "groups.json"), JSON.stringify(rooms));
  const updates = join(fixture.info.dataDir, "project-updates.json");
  if (existsSync(updates)) { const entries = JSON.parse(readFileSync(updates, "utf8")); delete entries[groupId]; writeFileSync(updates, JSON.stringify(entries)); }
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  bot.tasks.push({ ...bot.tasks[0], threadId: "desk-rootless", title: "rootless", channelProjectDesk: { groupId } });
  const desk = join(fixture.info.dataDir, "workspaces", botId, "threads", "desk-rootless");
  mkdirSync(desk, { recursive: true });
  writeFileSync(join(desk, "private.txt"), "desk file");
  writeFileSync(botsFile, JSON.stringify(bots));
  await fixture.restart(); await desktop();
  await waitFor(() => saved()?.projectModel === 2 && saved()?.oldFilesPending !== undefined);
  const waiting = [saved().cwd, saved().projectModel, saved().oldFilesPending?.root, (await api("GET", `/api/groups/${groupId}/project`)).oldFilesPending,
    readdirSync(workRoot), readdirSync(picked)];
  // The owner sets the project folder (no turn yet, so the room's folder is not fixed), then opens the project.
  await api("PATCH", `/api/groups/${groupId}`, { cwd: picked });
  await api("GET", `/api/groups/${groupId}/project`);
  await waitFor(() => saved().filesMergedAt != null);
  const file = join(picked, old, "Writer", "private.txt");
  const done = [saved().oldFiles?.root, saved().oldFilesPending, typeof saved().filesMergedAt, existsSync(file) && readFileSync(file, "utf8"),
    readdirSync(workRoot), readdirSync(picked), readFileSync(join(desk, "private.txt"), "utf8")];
  // Copied once: a later start neither copies again nor owes the copy again.
  const stamp = saved().filesMergedAt;
  await fixture.restart(); await desktop();
  await api("GET", `/api/groups/${groupId}/project`);
  await new Promise(resolve => setTimeout(resolve, 1000));
  const rebooted = [saved().filesMergedAt === stamp, saved().oldFilesPending, readdirSync(picked), existsSync(join(picked, old, "Writer")) && readdirSync(join(picked, old, "Writer"))];
  expect({ waiting, done, rebooted }).toEqual({
    waiting: [undefined, 2, undefined, true, [], []],
    done: [picked, undefined, "number", "desk file", [], [old], "desk file"],
    rebooted: [true, undefined, [old], ["private.txt"]],
  });
}, 120_000);

it("W-P04-LEGACY-FOLDER a 1.0.25 project whose Main already ran still takes the folder the owner sets, and its desk files copy there", async () => {
  // MAIN-RULING :30287 (2): the room's pin came from the open thread, so a project with one turn in Main refused the folder with 409 forever.
  const workRoot = join(base, "legacy-root"), picked = join(base, "legacy-picked");
  mkdirSync(workRoot); mkdirSync(picked);
  const model = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const botId = (await api("POST", "/api/bots", { name: "Scribe", modelSelection: { instanceId: "verification", model } })).bot.id;
  const groupId = (await api("POST", "/api/projects", { clientId: "rootless-ran", purpose: "Notes", mode: "bots", members: [botId], leadBotId: botId, folder: workRoot })).group.id;
  const saved = () => groups().find(g => g.id === groupId);
  const main = saved().threadId as string;
  await api("POST", `/api/groups/${groupId}/messages`, { text: "note the tide", threadId: main });
  await waitFor(() => saved()?.pinnedCwd === null);
  await fixture.stop();
  const rooms = groups(), room = rooms.find(g => g.id === groupId);
  delete room.projectModel; delete room.folderId;
  writeFileSync(join(fixture.info.dataDir, "groups.json"), JSON.stringify(rooms));
  const updates = join(fixture.info.dataDir, "project-updates.json");
  if (existsSync(updates)) { const entries = JSON.parse(readFileSync(updates, "utf8")); delete entries[groupId]; writeFileSync(updates, JSON.stringify(entries)); }
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  bot.tasks.push({ ...bot.tasks[0], threadId: "desk-ran", title: "ran", channelProjectDesk: { groupId } });
  const desk = join(fixture.info.dataDir, "workspaces", botId, "threads", "desk-ran");
  mkdirSync(desk, { recursive: true });
  writeFileSync(join(desk, "private.txt"), "ran desk");
  writeFileSync(botsFile, JSON.stringify(bots));
  await fixture.restart(); await desktop();
  await waitFor(() => saved()?.projectModel === 2 && saved()?.oldFilesPending !== undefined);
  const pins = () => [saved().pinnedCwd, (saved().tasks ?? []).filter((t: any) => t.threadId === main).map((t: any) => t.pinnedCwd)];
  const waiting = [saved().cwd, saved().projectModel, ...pins()];
  const patch = await fetch(fixture.info.url + `/api/groups/${groupId}`, { method: "PATCH", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ cwd: picked }) });
  expect(patch.status).toBe(200);
  await api("GET", `/api/groups/${groupId}/project`);
  await waitFor(() => saved().filesMergedAt != null);
  const file = join(picked, old, "Scribe", "private.txt");
  const done = [saved().cwd, saved().oldFilesPending, existsSync(file) && readFileSync(file, "utf8"), readdirSync(workRoot), readdirSync(picked),
    readFileSync(join(desk, "private.txt"), "utf8"), ...pins()];
  await fixture.restart(); await desktop();
  await api("GET", `/api/groups/${groupId}/project`);
  await new Promise(resolve => setTimeout(resolve, 1000));
  const rebooted = [saved().cwd, saved().oldFilesPending, readdirSync(picked), existsSync(join(picked, old, "Scribe")) ? readdirSync(join(picked, old, "Scribe")) : "no copy", ...pins()];
  expect({ waiting, done, rebooted }).toEqual({
    waiting: [undefined, 2, null, [null]],
    done: [picked, undefined, "ran desk", [], [old], "ran desk", null, [null]],
    rebooted: [picked, undefined, [old], ["private.txt"], null, [null]],
  });
}, 120_000);

it("W-P04-UNAVAILABLE-THEN-B a folder that is gone when the copy runs gets nothing, the copy lands in the next folder the owner sets, and the first stays empty when it is back", async () => {
  // MAIN-RULING :30287 (1), arb-p04-r3 NOTE: pin of the current pick. Nothing of A is saved before the record (server/project-old-files.ts:208-209).
  const workRoot = join(base, "gone-root"), first = join(base, "gone-a"), second = join(base, "gone-b");
  mkdirSync(workRoot); mkdirSync(first); mkdirSync(second);
  const model = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const botId = (await api("POST", "/api/bots", { name: "Keeper", modelSelection: { instanceId: "verification", model } })).bot.id;
  const groupId = (await api("POST", "/api/projects", { clientId: "rootless-gone", purpose: "Notes", mode: "bots", members: [botId], leadBotId: botId, folder: workRoot })).group.id;
  const saved = () => groups().find(g => g.id === groupId);
  await fixture.stop();
  const rooms = groups(), room = rooms.find(g => g.id === groupId);
  delete room.projectModel; delete room.folderId;
  writeFileSync(join(fixture.info.dataDir, "groups.json"), JSON.stringify(rooms));
  const updates = join(fixture.info.dataDir, "project-updates.json");
  if (existsSync(updates)) { const entries = JSON.parse(readFileSync(updates, "utf8")); delete entries[groupId]; writeFileSync(updates, JSON.stringify(entries)); }
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  bot.tasks.push({ ...bot.tasks[0], threadId: "desk-gone", title: "gone", channelProjectDesk: { groupId } });
  const desk = join(fixture.info.dataDir, "workspaces", botId, "threads", "desk-gone");
  mkdirSync(desk, { recursive: true });
  writeFileSync(join(desk, "private.txt"), "gone desk");
  writeFileSync(botsFile, JSON.stringify(bots));
  await fixture.restart(); await desktop();
  await waitFor(() => saved()?.projectModel === 2 && saved()?.oldFilesPending !== undefined);
  // The owner sets A, then A's drive is gone before the project is opened.
  await api("PATCH", `/api/groups/${groupId}`, { cwd: first });
  rmSync(first, { recursive: true });
  const opened = (await api("GET", `/api/groups/${groupId}/project`)).oldFilesPending;
  await new Promise(resolve => setTimeout(resolve, 1500));
  const gone = [opened, saved().oldFiles, saved().oldFilesPending !== undefined, saved().filesMergedAt, existsSync(first)];
  // The owner sets B and opens the project: the copy lands in B.
  await api("PATCH", `/api/groups/${groupId}`, { cwd: second });
  await api("GET", `/api/groups/${groupId}/project`);
  await waitFor(() => saved().filesMergedAt != null);
  const file = join(second, old, "Keeper", "private.txt");
  const done = [saved().cwd, saved().oldFiles?.root, saved().oldFilesPending, existsSync(file) && readFileSync(file, "utf8"), existsSync(first),
    readdirSync(workRoot), readFileSync(join(desk, "private.txt"), "utf8")];
  // A's drive is back: a reboot and an open keep the copy in B and make nothing in A.
  mkdirSync(first, { recursive: true });
  await fixture.restart(); await desktop();
  await api("GET", `/api/groups/${groupId}/project`);
  await new Promise(resolve => setTimeout(resolve, 1000));
  const rebooted = [saved().oldFiles?.root, saved().oldFilesPending, readdirSync(first), readdirSync(second), existsSync(join(second, old, "Keeper")) ? readdirSync(join(second, old, "Keeper")) : "no copy"];
  expect({ gone, done, rebooted }).toEqual({
    gone: [true, undefined, true, undefined, false],
    done: [second, second, undefined, "gone desk", false, [], "gone desk"],
    rebooted: [second, undefined, [], [old], ["private.txt"]],
  });
}, 120_000);

it("W-P04-REUPGRADE desk files made after an empty first pass and a rollback copy to the folder set at the re-upgrade, never to a later pick", async () => {
  // arb-p04-r2 High 2 (MAIN-RULING :28139). Projects are kept newest first, so "slow" copies before "again". "skips" later gets only what
  // is never copied, so it must not be left owing a copy.
  const keys = ["skips", "again", "slow"], ids = new Map<string, string>();
  const root = (key: string) => join(base, "re-" + key), moved = join(base, "re-again-moved");
  const saved = (key: string) => groups().find(g => g.id === ids.get(key));
  const model = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const botId = (await api("GET", "/api/bots")).bots.find((b: any) => b.name === "Writer")?.id
    ?? (await api("POST", "/api/bots", { name: "Writer", modelSelection: { instanceId: "verification", model } })).bot.id;
  for (const key of keys) {
    ids.set(key, (await api("POST", "/api/groups", { name: key, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group.id);
    mkdirSync(root(key));
    await api("PATCH", `/api/groups/${ids.get(key)}`, { channelProject: { goal: key } });
    await api("PATCH", `/api/groups/${ids.get(key)}`, { cwd: root(key) });
  }
  await fixture.stop();
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  const desk = (key: string) => join(fixture.info.dataDir, "workspaces", botId, "threads", "re-desk-" + key);
  for (const key of keys) {
    bot.tasks.push({ ...bot.tasks[0], threadId: "re-desk-" + key, title: key, channelProjectDesk: { groupId: ids.get(key) } });
    mkdirSync(desk(key), { recursive: true });
  }
  writeFileSync(botsFile, JSON.stringify(bots));
  // First 1.0.26 start: both desks are empty, so the pass finishes with nothing owed.
  await fixture.restart(); await desktop();
  await waitFor(() => keys.every(key => saved(key)?.filesMergedAt != null));
  const empty = keys.map(key => [typeof saved(key).filesMergedAt, saved(key).oldFilesPending, saved(key).oldFiles]);
  // A start with nothing new in the desks leaves groups.json as it was.
  await fixture.stop();
  const before = readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8");
  await fixture.restart(); await desktop();
  await api("GET", `/api/groups/${ids.get("again")}/project`);
  await new Promise(resolve => setTimeout(resolve, 1000));
  const unchanged = readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8") === before;
  // Back on 1.0.25 the bots write desk files, then 1.0.26 starts again.
  await fixture.stop();
  writeFileSync(join(desk("again"), "private.txt"), "again");
  for (const dir of ["node_modules", ".git", ".claude"]) { mkdirSync(join(desk("skips"), dir)); writeFileSync(join(desk("skips"), dir, "x"), "x"); }
  symlinkSync(join(desk("again"), "private.txt"), join(desk("skips"), "link.txt"));
  for (let i = 0; i < 10000; i++) writeFileSync(join(desk("slow"), `f${i}.txt`), String(i));
  mkdirSync(moved);
  const until = async (done: () => boolean) => { for (let i = 0; i < 6000 && !done() && (i < 400 || ["again", "slow"].some(key => saved(key).oldFilesPending)); i++) await new Promise(resolve => setTimeout(resolve, 25)); };
  await fixture.restart(); await desktop();
  await until(() => existsSync(join(root("slow"), old, "Writer", "f0.txt")));
  // While "slow" copies, the owner moves "again" to another folder, and the app crashes.
  const copying = existsSync(join(root("again"), old));
  await api("PATCH", `/api/groups/${ids.get("again")}`, { cwd: moved });
  const gone = new Promise(resolve => fixture.child.once("exit", resolve));
  fixture.child.kill("SIGKILL");
  await gone;
  await fixture.restart(); await desktop();
  await until(() => ["again", "slow"].every(key => !saved(key).oldFilesPending && saved(key).oldFiles));
  const file = join(root("again"), old, "Writer", "private.txt");
  const placed = [copying, saved("again").oldFiles?.root, existsSync(file) && readFileSync(file, "utf8"), readdirSync(moved)];
  const skips = [saved("skips").oldFilesPending, saved("skips").oldFiles, readdirSync(root("skips"))];
  expect({ empty, unchanged, placed, skips }).toEqual({
    empty: Array(3).fill(["number", undefined, undefined]),
    unchanged: true,
    placed: [false, root("again"), "again", []],
    skips: [undefined, undefined, []],
  });
}, 300_000);

it("W-P04-VANISHED a new desk file gone again before the copy leaves no copy owed; an unread desk keeps it owed", async () => {
  // MAIN-RULING :28316 (r65 NOTE): the boot finds a new desk file after an empty first pass and saves the copy as owed (:273), then the file is
  // removed while an earlier project copies, before this project's scan. "away" loses its whole desk folder instead, as a disconnected drive.
  const keys = ["vanish", "away", "slow2"], ids = new Map<string, string>();
  const root = (key: string) => join(base, "va-" + key);
  const saved = (key: string) => groups().find(g => g.id === ids.get(key));
  const model = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const botId = (await api("GET", "/api/bots")).bots.find((b: any) => b.name === "Writer")?.id
    ?? (await api("POST", "/api/bots", { name: "Writer", modelSelection: { instanceId: "verification", model } })).bot.id;
  for (const key of keys) {
    ids.set(key, (await api("POST", "/api/groups", { name: key, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group.id);
    mkdirSync(root(key));
    await api("PATCH", `/api/groups/${ids.get(key)}`, { channelProject: { goal: key } });
    await api("PATCH", `/api/groups/${ids.get(key)}`, { cwd: root(key) });
  }
  await fixture.stop();
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  const desk = (key: string) => join(fixture.info.dataDir, "workspaces", botId, "threads", "va-desk-" + key);
  for (const key of keys) {
    bot.tasks.push({ ...bot.tasks[0], threadId: "va-desk-" + key, title: key, channelProjectDesk: { groupId: ids.get(key) } });
    mkdirSync(desk(key), { recursive: true });
  }
  writeFileSync(botsFile, JSON.stringify(bots));
  await fixture.restart(); await desktop();
  await waitFor(() => keys.every(key => saved(key)?.filesMergedAt != null));
  const stamp = saved("vanish").filesMergedAt;
  // Back on 1.0.25 the bots write desk files, then 1.0.26 starts again.
  await fixture.stop();
  writeFileSync(join(desk("vanish"), "draft.txt"), "draft");
  writeFileSync(join(desk("away"), "kept.txt"), "kept");
  for (let i = 0; i < 10000; i++) writeFileSync(join(desk("slow2"), `f${i}.txt`), String(i));
  const until = async (done: () => boolean) => { for (let i = 0; i < 6000 && !done() && (i < 400 || saved("slow2").oldFilesPending); i++) await new Promise(resolve => setTimeout(resolve, 25)); };
  await fixture.restart(); await desktop();
  await until(() => existsSync(join(root("slow2"), old, "Writer", "f0.txt")));
  const owed = [saved("vanish").oldFilesPending?.root, saved("away").oldFilesPending?.root];
  rmSync(join(desk("vanish"), "draft.txt"));
  renameSync(desk("away"), desk("away") + "-off");
  await until(() => !!saved("slow2").oldFiles && !saved("slow2").oldFilesPending);
  await new Promise(resolve => setTimeout(resolve, 1000));
  const read = async (key: string) => (await api("GET", `/api/groups/${ids.get(key)}/project`)).oldFilesPending;
  const vanished = [await read("vanish"), saved("vanish").oldFilesPending, saved("vanish").filesMergedAt === stamp, saved("vanish").oldFiles, readdirSync(root("vanish"))];
  const away = [await read("away"), saved("away").oldFilesPending?.root, readdirSync(root("away"))];
  // The drive comes back: opening the project brings the file in.
  renameSync(desk("away") + "-off", desk("away"));
  await read("away");
  await waitFor(() => !saved("away").oldFilesPending);
  const kept = join(root("away"), old, "Writer", "kept.txt");
  const back = [saved("away").oldFilesPending, existsSync(kept) && readFileSync(kept, "utf8")];
  expect({ owed, vanished, away, back }).toEqual({
    owed: [root("vanish"), root("away")],
    vanished: [false, undefined, true, undefined, []],
    away: [true, root("away"), []],
    back: [undefined, "kept"],
  });
}, 300_000);

it("W-P04-VANISHED-RECOVERY recovery debt after a first copy is never cleared by an empty desk scan (W-P10F)", async () => {
  // MAIN-RULING :28316: only the debt of a project with no copy yet is cleared. Here the copy was made, later desk work is owed while the
  // project folder's drive is away, and the desk is empty again when the drive comes back: the debt stays.
  const dest = join(base, "rec-dest");
  mkdirSync(dest);
  const model = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const botId = (await api("GET", "/api/bots")).bots.find((b: any) => b.name === "Writer")?.id
    ?? (await api("POST", "/api/bots", { name: "Writer", modelSelection: { instanceId: "verification", model } })).bot.id;
  const groupId = (await api("POST", "/api/groups", { name: "rec", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group.id;
  await api("PATCH", `/api/groups/${groupId}`, { channelProject: { goal: "rec" } });
  await api("PATCH", `/api/groups/${groupId}`, { cwd: dest });
  const saved = () => groups().find(g => g.id === groupId);
  await fixture.stop();
  const botsFile = join(fixture.info.dataDir, "bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  bot.tasks.push({ ...bot.tasks[0], threadId: "rec-desk", title: "rec", channelProjectDesk: { groupId } });
  const desk = join(fixture.info.dataDir, "workspaces", botId, "threads", "rec-desk");
  mkdirSync(desk, { recursive: true });
  writeFileSync(join(desk, "first.txt"), "first");
  writeFileSync(botsFile, JSON.stringify(bots));
  await fixture.restart(); await desktop();
  await waitFor(() => !!saved()?.oldFiles && saved()?.filesMergedAt != null);
  const copied = existsSync(join(dest, old, "Writer", "first.txt"));
  await fixture.stop();
  writeFileSync(join(desk, "later.txt"), "later");
  renameSync(dest, dest + "-off");
  await fixture.restart(); await desktop();
  await waitFor(() => saved()?.oldFilesPending !== undefined);
  await new Promise(resolve => setTimeout(resolve, 1000));
  rmSync(join(desk, "later.txt"));
  renameSync(dest + "-off", dest);
  const read = async () => (await api("GET", `/api/groups/${groupId}/project`)).oldFilesPending;
  await read();
  await new Promise(resolve => setTimeout(resolve, 1000));
  expect([copied, await read(), saved().oldFilesPending?.root]).toEqual([true, true, dest]);
}, 300_000);
