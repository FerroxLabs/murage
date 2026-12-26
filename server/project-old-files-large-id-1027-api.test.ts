// SPDX-License-Identifier: AGPL-3.0-or-later
// A folder's id is a 64-bit number. Windows drives and many network drives use ids above 2^53, where a plain number is rounded and a
// saved exact id is not. The server here reads such ids for the project folders below; nothing else of it is changed.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const old = "From before the update";
const exact = (40n << 48n) + 1_001n, dev = 7n;
// fresh: first start after the update. waiting: 1.0.26 already left it waiting. begun: 1.0.26 stopped in the middle of the copy.
// legacy: 1.0.26 left it waiting and saved nothing but the rounded id (a project without a pinned folder).
// replaced, reverse: another folder at the same path, whose id differs from the saved one but rounds to the same number (replaced: the
// folder there now has the round id; reverse: the saved one has). swapped: the first look at the folder in the copy still finds another drive.
// target, folder, resumed: the server is killed in the middle of the copy; then the reserved folder, the project folder or nothing is replaced.
const keys = ["resumed", "folder", "target", "swapped", "fresh", "waiting", "begun", "legacy", "reverse", "replaced"] as const;
const killed = ["target", "folder", "resumed"] as const;
const wanted = exact + 12n, even = exact + 15n;
const onDisk = { fresh: exact, waiting: exact + 4n, begun: exact + 8n, replaced: exact + 11n, reverse: even + 1n,
  swapped: exact + 20n, target: exact + 24n, folder: exact + 28n, resumed: exact + 32n, legacy: exact + 44n };
const reserved = exact + 36n, otherDrive = exact + 40n;
const id = (value: bigint) => `${dev}:${value}`, rounded = (value: bigint) => `${dev}:${Number(value)}`;
let fixture: VerificationServer, base: string, headers: Record<string, string>;
const ids = new Map<string, string>(), seen = new Map<string, unknown>();
const root = (key: string) => join(base, key);
const groups = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[];
const settled = (key: string) => saved(key).filesMergedAt != null;
const saved = (key: string) => groups().find(g => g.id === ids.get(key));
async function until(done: () => boolean, tries = 400) {
  for (let i = 0; i < tries && !done(); i++) await new Promise(resolve => setTimeout(resolve, 50));
}
const result = async (key: string) => {
  const file = join(root(key), old, "Writer", "draft.txt"), read = await api("GET", `/api/groups/${ids.get(key)}/project`);
  return [typeof saved(key).filesMergedAt, existsSync(file) && readFileSync(file, "utf8"), read.oldFilesPending, read.oldFilesAvailable, readdirSync(root(key))];
};
/** The ids the next server reads, by path, and what happens to it. */
const disk = { ids: {} as Record<string, string>, killAt: "", swap: "" };
const writeDisk = () => writeFileSync(join(base, "disk.json"), JSON.stringify(disk));
async function api(method: string, route: string, body?: unknown) {
  const response = await fetch(fixture.info.url + route, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${method} ${route} returned ${response.status}`);
  return await response.json() as any;
}
async function desktop() {
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).secret };
}

beforeAll(async () => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "large-id-")));
  for (const key of keys) disk.ids[root(key)] = String(onDisk[key]);
  disk.ids[join(root("target"), old)] = String(reserved);
  writeDisk();
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const disk = JSON.parse(fs.readFileSync(${JSON.stringify(join(base, "disk.json"))}, "utf8"));
    const read = (path, stat, ino = disk.ids[String(path)]) => {
      if (stat && ino) { const big = typeof stat.ino === "bigint"; stat.dev = big ? ${dev}n : ${dev}; stat.ino = big ? BigInt(ino) : Number(ino); }
      return stat;
    };
    for (const name of ["mkdirSync", "mkdtempSync"]) {
      const real = fs[name];
      fs[name] = (path, ...rest) => { if (disk.killAt && String(path).startsWith(disk.killAt)) process.kill(process.pid, "SIGKILL"); return real(path, ...rest); };
    }
    for (const name of ["statSync", "lstatSync"]) { const real = fs[name]; fs[name] = Object.assign((path, ...rest) => read(path, real(path, ...rest)), real); }
    for (const name of ["stat", "lstat"]) { const real = fs.promises[name]; fs.promises[name] = async (path, ...rest) => read(path, await real(path, ...rest)); }
    // the drive comes back between two looks: after the desk is read, only the first look finds the other drive's folder
    let looks = 0;
    const readdir = fs.promises.readdir, look = fs.lstatSync;
    fs.promises.readdir = async (path, ...rest) => { if (disk.swap && String(path).endsWith("desk-swapped")) looks = 1; return await readdir(path, ...rest); };
    fs.lstatSync = Object.assign((path, ...rest) => {
      const stat = look(path, ...rest);
      return looks && String(path) === disk.swap ? (looks = 0, read(path, stat, "${otherDrive}")) : stat;
    }, look);
    syncBuiltinESMExports();
  ` });
  await desktop();
  const model = (await api("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const botId = (await api("POST", "/api/bots", { name: "Writer", modelSelection: { instanceId: "verification", model } })).bot.id;
  for (const key of keys) {
    const room = (await api("POST", "/api/groups", { name: key, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
    ids.set(key, room.id);
    mkdirSync(root(key));
    await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: key } });
    await api("PATCH", `/api/groups/${room.id}`, { cwd: root(key) });
  }
  seen.set("pins", keys.map(key => saved(key).folderId));
  await fixture.stop();
  const rooms = groups(), room = (key: string) => rooms.find(g => g.id === ids.get(key));
  room("waiting").oldFilesPending = { root: root("waiting"), rootId: id(onDisk.waiting) };
  room("begun").oldFilesPending = { root: root("begun"), rootId: id(onDisk.begun) };
  room("begun").oldFiles = { root: root("begun"), rootId: rounded(onDisk.begun), name: old, made: false };
  room("replaced").folderId = id(wanted);
  room("replaced").oldFilesPending = { root: root("replaced"), rootId: id(wanted) };
  delete room("legacy").folderId;
  room("legacy").oldFilesPending = { root: root("legacy"), rootId: rounded(onDisk.legacy) };
  room("reverse").folderId = id(even);
  room("reverse").oldFilesPending = { root: root("reverse"), rootId: id(even) };
  writeFileSync(join(fixture.info.dataDir, "groups.json"), JSON.stringify(rooms));
  const botsFile = join(fixture.info.dataDir, "bots.json"), bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((b: any) => b.id === botId);
  for (const key of keys) {
    bot.tasks.push({ ...bot.tasks[0], threadId: "desk-" + key, title: key, channelProjectDesk: { groupId: ids.get(key) } });
    const desk = join(fixture.info.dataDir, "workspaces", botId, "threads", "desk-" + key);
    mkdirSync(desk, { recursive: true });
    writeFileSync(join(desk, "draft.txt"), key);
  }
  writeFileSync(botsFile, JSON.stringify(bots));
  for (const key of killed) renameSync(root(key), root(key) + "-away");
  disk.swap = root("swapped"); writeDisk();
  await fixture.restart(); await desktop();
  // Projects are copied one after another, the newest first: "replaced" and "reverse" are settled before the four below are.
  await until(() => ["fresh", "waiting", "begun", "legacy"].every(settled));
  for (const key of ["fresh", "waiting", "begun", "legacy", "reverse", "replaced"]) seen.set(key, await result(key));
  await until(() => saved("swapped").oldFiles !== undefined, 40);
  seen.set("swap", saved("swapped").oldFiles?.rootId);
  // Each of these gets its drive back and the server dies in its copy. What is replaced is replaced before the next start.
  disk.swap = "";
  for (const key of killed) {
    disk.killAt = join(root(key), old, ...(key === "target" ? [".murage-copy-"] : [])); writeDisk();
    await fixture.restart(); await desktop();
    renameSync(root(key) + "-away", root(key));
    const child = fixture.child, dead = new Promise(resolve => child.once("exit", resolve));
    await api("GET", `/api/groups/${ids.get(key)}/project`).catch(() => {}); // the kill can come before the answer is read
    await dead;
    seen.set(key + " killed", [saved(key).oldFiles.made, existsSync(join(root(key), old))]);
    if (key === "folder") disk.ids[root(key)] = String(onDisk.folder - 1n);
    if (key === "target") disk.ids[join(root(key), old)] = String(reserved - 1n);
  }
  disk.killAt = ""; writeDisk();
  await fixture.restart(); await desktop();
  // "resumed" is the oldest project, so the two that must get nothing were tried before it.
  await until(() => settled("resumed"));
  for (const key of ["swapped", ...killed]) seen.set(key, await result(key));
}, 120_000);
afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

it("the saved folder id is exact and differs from its rounded number", () => {
  expect(seen.get("pins")).toEqual(keys.map(key => id(onDisk[key])));
  for (const key of ["fresh", "waiting", "begun", "legacy"] as const) expect(rounded(onDisk[key])).not.toBe(id(onDisk[key]));
  expect(rounded(wanted)).toBe(rounded(onDisk.replaced));
  expect(rounded(even)).toBe(id(even));
  expect(rounded(onDisk.reverse)).toBe(id(even));
  expect(rounded(onDisk.folder - 1n)).toBe(rounded(onDisk.folder));
  expect(rounded(reserved - 1n)).toBe(rounded(reserved));
});

for (const key of ["fresh", "waiting", "begun", "legacy"] as const) {
  it(`old files reach a project folder with a large id: ${key}`, () => {
    expect(seen.get(key)).toEqual(["number", key, false, true, [old]]);
  });
}

for (const key of ["replaced", "reverse"] as const) {
  it(`another folder whose large id rounds to the same number gets no copy: ${key}`, () => {
    expect(seen.get(key)).toEqual(["undefined", false, true, false, []]);
  });
}

it("beside the exact id the rounded one stays saved, as 1.0.26 reads it", () => {
  for (const key of ["fresh", "waiting", "begun", "legacy"] as const) expect(saved(key).oldFiles).toMatchObject({ rootId: rounded(onDisk[key]), rootExact: id(onDisk[key]) });
  expect(saved("target").oldFiles).toMatchObject({ targetId: rounded(reserved), targetExact: id(reserved) });
});

it("the folder that was checked is the one that is saved, also when the drive changes between two looks", () => {
  expect(seen.get("swap")).toBeUndefined();
  expect(seen.get("swapped")).toEqual(["number", "swapped", false, true, [old]]);
});

it("a copy killed before its folder was made goes on in the same project folder", () => {
  expect(seen.get("resumed killed")).toEqual([false, false]);
  expect(seen.get("resumed")).toEqual(["number", "resumed", false, true, [old]]);
});

it("a copy killed before its folder was made never goes on in a replaced project folder", () => {
  expect(seen.get("folder killed")).toEqual([false, false]);
  expect(seen.get("folder")).toEqual(["undefined", false, true, false, []]);
});

it("a copy killed after its folder was made never goes on in a replaced one", () => {
  expect(seen.get("target killed")).toEqual([true, true]);
  expect((seen.get("target") as unknown[]).slice(0, 3)).toEqual(["undefined", false, true]);
});
