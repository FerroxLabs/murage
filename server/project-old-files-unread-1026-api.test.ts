// SPDX-License-Identifier: AGPL-3.0-or-later
// Owners: q1026-proj-core migration and boot/open witnesses, laptop MAIN intake.
// The server boots with 1.0.25 desk records and real files. Opening a project
// after its desk returns goes through the desktop retry route.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, base: string, headers: Record<string, string>;
const old = "From before the update";
const keys = ["initial-empty", "initial-mixed", "later-mixed", "last"] as const;
type Key = typeof keys[number];
const ids = new Map<Key, string>();
const before = new Map<Key, { pending: boolean; stamp: number | undefined; readableCopy: string | undefined }>();
const data = (file: string) => join(fixture.info.dataDir, file);
const groups = () => JSON.parse(readFileSync(data("groups.json"), "utf8")) as any[];
const saved = (key: Key) => groups().find(group => group.id === ids.get(key));
const output = (key: Key, ...parts: string[]) => join(base, key, old, "Writer", ...parts);
let completed: number;

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  if (!response.ok) throw new Error(`${method} ${path} returned ${response.status}`);
  return await response.json() as any;
}
async function desktop() {
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).secret };
}
const read = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : undefined;
const waitFor = async (ready: () => boolean) => {
  for (let i = 0; i < 100 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 50));
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  await desktop();
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "old-desk-return-")));
  const model = (await api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const botId = (await api("POST", "/api/bots", { name: "Writer", modelSelection: { instanceId: "verification", model } })).bot.id;
  for (const key of keys) {
    const room = (await api("POST", "/api/groups", { name: key, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group;
    ids.set(key, room.id);
    mkdirSync(join(base, key));
    await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: key } });
    await api("PATCH", `/api/groups/${room.id}`, { cwd: join(base, key) });
  }
  await fixture.stop();
  const botsFile = data("bots.json");
  const bots = JSON.parse(readFileSync(botsFile, "utf8"));
  const bot = (Array.isArray(bots) ? bots : bots.bots).find((entry: any) => entry.id === botId);
  const desk = (key: Key, title: string) => join(fixture.info.dataDir, "workspaces", botId, "threads", `${key}-${title}`);
  for (const key of keys) {
    const titles = key === "initial-empty" ? ["Away"] : key === "last" ? ["Here"] : ["Here", "Away"];
    for (const title of titles) {
      bot.tasks.push({ ...bot.tasks[0], threadId: `${key}-${title}`, title, channelProjectDesk: { groupId: ids.get(key) } });
      mkdirSync(desk(key, title), { recursive: true });
      writeFileSync(join(desk(key, title), "first.txt"), title);
      if (title === "Away" && key !== "later-mixed") renameSync(desk(key, title), desk(key, title) + "-off");
    }
  }
  writeFileSync(botsFile, JSON.stringify(bots));
  // Migration is serial in groups.json order. A copy in the last project marks the end of each scan.
  const sorted = keys.map(key => saved(key));
  const others = groups().filter(group => !sorted.some(project => project.id === group.id));
  writeFileSync(data("groups.json"), JSON.stringify([...others, ...sorted]));
  await fixture.restart(); await desktop();
  await waitFor(() => saved("last")?.filesMergedAt !== undefined);
  for (const key of ["initial-empty", "initial-mixed"] as const) {
    before.set(key, { pending: Boolean(saved(key).oldFilesPending), stamp: saved(key).filesMergedAt, readableCopy: read(output(key, "Here", "first.txt")) });
  }
  completed = saved("later-mixed").filesMergedAt;
  await fixture.stop();
  writeFileSync(join(desk("later-mixed", "Here"), "new.txt"), "readable change");
  writeFileSync(join(desk("later-mixed", "Away"), "new.txt"), "older than the incomplete pass");
  renameSync(desk("later-mixed", "Away"), desk("later-mixed", "Away") + "-off");
  writeFileSync(join(desk("last", "Here"), "new.txt"), "second scan complete");
  await fixture.restart(); await desktop();
  await waitFor(() => read(output("last", "new.txt")) === "second scan complete");
  before.set("later-mixed", { pending: Boolean(saved("later-mixed").oldFilesPending), stamp: saved("later-mixed").filesMergedAt,
    readableCopy: read(output("later-mixed", "Here", "new.txt")) });
  for (const key of ["initial-empty", "initial-mixed", "later-mixed"] as const) {
    renameSync(desk(key, "Away") + "-off", desk(key, "Away"));
    await api("GET", `/api/groups/${ids.get(key)}/project`);
  }
  await waitFor(() => !saved("later-mixed")?.oldFilesPending);
}, 120_000);

afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

it.each(["initial-empty", "initial-mixed", "later-mixed"] as const)("W-P04-UNREAD %s holds its last full stamp and copies the returning desk on open", (key) => {
  const later = key === "later-mixed";
  const path = key === "initial-empty" ? ["first.txt"] : ["Away", later ? "new.txt" : "first.txt"];
  expect({ firstPass: typeof completed, before: before.get(key), pending: saved(key).oldFilesPending, bytes: read(output(key, ...path)) }).toEqual({
    firstPass: "number", before: { pending: true, stamp: later ? completed : undefined, readableCopy: later ? "readable change" : key === "initial-mixed" ? "Here" : undefined },
    pending: undefined, bytes: later ? "older than the incomplete pass" : "Away",
  });
});
