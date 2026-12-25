// SPDX-License-Identifier: AGPL-3.0-or-later
// A folder's id is a 64-bit number. Windows drives and many network drives use ids above 2^53, where a plain number is rounded and a
// saved exact id is not. The server here reads such ids for the project folders below; nothing else of it is changed.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const old = "From before the update";
const exact = (40n << 48n) + 1_001n, dev = 7n;
// fresh: first start after the update. waiting: 1.0.26 already left it waiting. begun: 1.0.26 stopped in the middle of the copy.
// replaced: another folder at the same path, whose id differs from the saved one but rounds to the same number.
const keys = ["fresh", "waiting", "begun", "replaced"] as const;
const onDisk = { fresh: exact, waiting: exact + 4n, begun: exact + 8n, replaced: exact + 11n }, wanted = exact + 12n;
const id = (value: bigint) => `${dev}:${value}`, rounded = (value: bigint) => `${dev}:${Number(value)}`;
let fixture: VerificationServer, base: string, headers: Record<string, string>;
const ids = new Map<string, string>(), seen = new Map<string, unknown>();
const root = (key: string) => join(base, key);
const groups = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[];
const saved = (key: string) => groups().find(g => g.id === ids.get(key));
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
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const large = new Map(${JSON.stringify(keys.map(key => [root(key), String(onDisk[key])]))});
    const read = (path, stat) => {
      const ino = large.get(String(path));
      if (stat && ino) { const big = typeof stat.ino === "bigint"; stat.dev = big ? ${dev}n : ${dev}; stat.ino = big ? BigInt(ino) : Number(ino); }
      return stat;
    };
    for (const name of ["statSync", "lstatSync"]) { const real = fs[name]; fs[name] = Object.assign((path, ...rest) => read(path, real(path, ...rest)), real); }
    for (const name of ["stat", "lstat"]) { const real = fs.promises[name]; fs.promises[name] = async (path, ...rest) => read(path, await real(path, ...rest)); }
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
  await fixture.restart(); await desktop();
  // Projects are copied one after another, the newest first: "replaced" is settled before the three below are.
  for (let i = 0; i < 400 && !["fresh", "waiting", "begun"].every(key => saved(key).filesMergedAt != null); i++) await new Promise(resolve => setTimeout(resolve, 50));
  for (const key of keys) {
    const file = join(root(key), old, "Writer", "draft.txt"), read = await api("GET", `/api/groups/${ids.get(key)}/project`);
    seen.set(key, [typeof saved(key).filesMergedAt, existsSync(file) && readFileSync(file, "utf8"), read.oldFilesPending, read.oldFilesAvailable, readdirSync(root(key))]);
  }
}, 120_000);
afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

it("the saved folder id is exact and differs from its rounded number", () => {
  expect(seen.get("pins")).toEqual(keys.map(key => id(onDisk[key])));
  for (const key of ["fresh", "waiting", "begun"] as const) expect(rounded(onDisk[key])).not.toBe(id(onDisk[key]));
  expect(rounded(wanted)).toBe(rounded(onDisk.replaced));
});

for (const key of ["fresh", "waiting", "begun"] as const) {
  it(`old files reach a project folder with a large id: ${key}`, () => {
    expect(seen.get(key)).toEqual(["number", key, false, true, [old]]);
  });
}

it("another folder whose large id rounds to the same number gets no copy", () => {
  expect(seen.get("replaced")).toEqual(["undefined", false, true, false, []]);
});
