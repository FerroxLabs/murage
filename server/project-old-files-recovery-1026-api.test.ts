// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 project update, design r4 7.2 "Later changes" and 7.5 row "back on 1.0.25 ... then 1.0.26 boots again" (ledger P10f, design review
// A-H6: repeated-downgrade byte coverage). Owners: the copy step + oldFiles/filesMergedAt = q1026-proj-core; rulings = MAIN.
// Entry: real boots of the server. Between boots the desk is changed while the server is stopped, as work on 1.0.25 leaves it: a changed file,
// a new file, a rewrite that kept its old modified time (a copy made with preserved timestamps), a folder of older files moved in, a second
// round of changes to one file, and a desk edit after a pass that was stopped half way.
// Nothing here calls the copy step directly.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>, base: string, folder: string, roomId: string, desk: string;
async function setup(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = await response.json().catch(() => null) as any;
  if (response.status > 299) throw new Error(`setup: ${method} ${path} answered ${response.status} ${JSON.stringify(json)}`);
  return json;
}
const secret = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const groups = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")) as any[];
const room = () => groups().find(g => g.id === roomId);
/** Every file under a folder with its bytes, the notes file left out, sorted. */
const tree = (root: string): string[] => !existsSync(root) ? [] : readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter(rel => !rel.endsWith("UPGRADE-NOTES.md") && lstatSync(join(root, rel)).isFile()).map(rel => `${rel.replaceAll(sep, "/")} = ${readFileSync(join(root, rel), "utf8")}`).sort();
/** Soft wait for a pass after `stamp` to finish: never throws, so a base without the pass fails at the row's own assertion. */
async function passAfter(stamp: number) {
  for (let i = 0; i < 150 && !(room()?.filesMergedAt > stamp && !room()?.oldFiles?.later); i++) await new Promise(r => setTimeout(r, 100));
}
const OLD = "From before the update", LATER = `${OLD} (later changes)`;
const snap: Record<string, string[]> = {};
let stamps: number[] = [], firstCopy: string[] = [];

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  await secret();
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "p10f-")));
  const modelId = (await setup("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const botId = (await setup("POST", "/api/bots", { name: "Solo", modelSelection: { instanceId: "verification", model: modelId } })).bot.id;
  roomId = (await setup("POST", "/api/groups", { name: "again", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group.id;
  await setup("PATCH", `/api/groups/${roomId}`, { channelProject: { goal: "again" } });
  folder = join(base, "again"); mkdirSync(folder);
  await setup("PATCH", `/api/groups/${roomId}`, { cwd: folder });
  await fixture.stop();
  // the 1.0.25 project's desk thread, written into bots.json while the server is stopped, with its files
  const file = join(fixture.info.dataDir, "bots.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  const bot = (Array.isArray(saved) ? saved : saved.bots).find((b: any) => b.id === botId);
  bot.tasks = [...bot.tasks, { ...structuredClone(bot.tasks[0]), threadId: "desk-p10f", title: "Desk", createdAt: 1, channelProjectDesk: { groupId: roomId } }];
  writeFileSync(file, JSON.stringify(saved));
  desk = join(fixture.info.dataDir, "workspaces", botId, "threads", "desk-p10f"); mkdirSync(desk, { recursive: true });
  for (const [name, text] of [["a.txt", "a0"], ["c.txt", "c0"], ["keep.txt", "k0"]]) writeFileSync(join(desk, name!), text!);
  mkdirSync(join(base, "older")); writeFileSync(join(base, "older", "o.txt"), "o0"); // made before the update, moved into the desk on 1.0.25
  mkdirSync(join(base, "replacement-desk"));
  writeFileSync(join(base, "replacement-desk", "moved-file.txt"), "k0");
  // first 1.0.26 start: the update copies the desk once
  await fixture.restart(); await secret(); await passAfter(-1);
  stamps.push(room()?.filesMergedAt ?? -1); firstCopy = tree(join(folder, OLD));
  await fixture.stop();
  // back on 1.0.25: a.txt changed, n.txt new, c.txt rewritten by a copy that kept its old modified time
  const old = lstatSync(join(desk, "c.txt")).mtime;
  writeFileSync(join(desk, "a.txt"), "a1"); writeFileSync(join(desk, "n.txt"), "n1");
  writeFileSync(join(desk, "c.txt"), "c1"); utimesSync(join(desk, "c.txt"), old, old);
  renameSync(join(base, "older"), join(desk, "older"));
  await fixture.restart(); await secret(); await passAfter(stamps[0]!);
  stamps.push(room()?.filesMergedAt ?? -1); snap.one = tree(folder);
  await fixture.stop();
  // back on 1.0.25 a second time: a.txt changed again
  writeFileSync(join(desk, "a.txt"), "a2");
  await fixture.restart(); await secret(); await passAfter(stamps[1]!);
  stamps.push(room()?.filesMergedAt ?? -1); snap.two = tree(folder);
  await fixture.stop();
  // a later pass stopped half way (its folder reserved and made, a.txt placed as the desk then held it), then a.txt changed on 1.0.25 again
  const all = groups(), record = all.find(g => g.id === roomId);
  record.oldFiles = { ...record.oldFiles, later: { name: `${LATER} 3`, made: true } }; writeFileSync(join(fixture.info.dataDir, "groups.json"), JSON.stringify(all));
  mkdirSync(join(folder, `${LATER} 3`, "Solo"), { recursive: true }); writeFileSync(join(folder, `${LATER} 3`, "Solo", "a.txt"), "a3 half");
  writeFileSync(join(desk, "a.txt"), "a3");
  await fixture.restart(); await secret(); await passAfter(stamps[2]!);
  await fixture.restart(); await secret(); await passAfter(stamps[2]!);
  stamps.push(room()?.filesMergedAt ?? -1); snap.resume = tree(folder);
  // a start with nothing changed
  await fixture.restart(); await secret(); await new Promise(r => setTimeout(r, 1500));
  snap.three = tree(folder); snap.record = [JSON.stringify(room()?.oldFiles)];
  await fixture.stop();
  renameSync(desk, join(base, "previous-desk"));
  renameSync(join(base, "replacement-desk"), desk);
  await fixture.restart(); await secret(); await passAfter(stamps[3]!);
  snap.replaced = tree(folder);
}, 420_000);
afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

it("W-P10F-ONE: desk work done after going back is copied at the next start, a timestamp-keeping rewrite too; the first copy is byte-equal", () => {
  expect([firstCopy, snap.one]).toEqual([
    ["Solo/a.txt = a0", "Solo/c.txt = c0", "Solo/keep.txt = k0"],
    [`${OLD}/Solo/a.txt = a0`, `${OLD}/Solo/c.txt = c0`, `${OLD}/Solo/keep.txt = k0`, `${LATER}/Solo/a.txt = a1`, `${LATER}/Solo/c.txt = c1`, `${OLD}/Solo/n.txt = n1`, `${OLD}/Solo/older/o.txt = o0`].sort()]);
});

it("W-P10F-TWO: a second round of work after going back again is copied too, into a new folder; no earlier copy is overwritten", () => {
  expect([snap.two!.filter(line => line.startsWith(`${LATER} 2/`)), snap.two!.filter(line => line.includes("/Solo/a.txt"))]).toEqual([
    [`${LATER} 2/Solo/a.txt = a2`],
    [`${OLD}/Solo/a.txt = a0`, `${LATER}/Solo/a.txt = a1`, `${LATER} 2/Solo/a.txt = a2`].sort()]);
});

it("W-P10F-RESUME: a desk edit after a pass stopped half way is copied at a later start, never left out by the half-made copy", () => {
  expect(snap.resume!.filter(line => line.endsWith("/Solo/a.txt = a3"))).toEqual([`${LATER} 4/Solo/a.txt = a3`]);
});

it("W-P10F-RERUN: a start with nothing changed in the desk makes nothing and leaves no reservation", () => {
  expect([snap.three, snap.record!.some(record => record.includes('"later"'))]).toEqual([snap.resume, false]);
});

it("W-P10F-ROOT: an older file carried in by replacing the desk root is copied", () => {
  expect(snap.replaced).toContain(`${OLD}/Solo/moved-file.txt = k0`);
});

it("W-P10F-RESERVED: a replacement recovery folder keeps its bytes and does not receive notes", () => {
  const replaced = join(folder, `${LATER} 3`);
  expect([tree(replaced), existsSync(join(replaced, "UPGRADE-NOTES.md")), snap.resume!.includes(`${LATER} 4/Solo/a.txt = a3`)])
    .toEqual([["Solo/a.txt = a3 half"], false, true]);
});

it("W-P10F-FIRST-RESUME: a changed desk file during an interrupted first copy keeps both byte versions", async () => {
  const model = (await setup("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const worker = (await setup("POST", "/api/bots", { name: "Ledger worker", modelSelection: { instanceId: "verification", model } })).bot;
  const project = (await setup("POST", "/api/groups", { name: "First interrupted copy", memberIds: [worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: worker.id } } })).group;
  await setup("PATCH", `/api/groups/${project.id}`, { channelProject: { goal: "Copy the ledger" } });
  const projectFolder = join(base, "first-interrupted");
  mkdirSync(projectFolder);
  await setup("PATCH", `/api/groups/${project.id}`, { cwd: projectFolder });
  await fixture.stop();
  const file = join(fixture.info.dataDir, "bots.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  const bot = (Array.isArray(saved) ? saved : saved.bots).find((entry: any) => entry.id === worker.id);
  const threadId = "desk-first-interrupted";
  bot.tasks.push({ ...bot.tasks[0], threadId, title: "Earlier desk", channelProjectDesk: { groupId: project.id } });
  writeFileSync(file, JSON.stringify(saved));
  const source = join(fixture.info.dataDir, "workspaces", worker.id, "threads", threadId);
  mkdirSync(source, { recursive: true });
  const earlier = join(projectFolder, OLD, "Ledger worker");
  mkdirSync(earlier, { recursive: true });
  writeFileSync(join(earlier, "ledger.txt"), "first saved ledger");
  const earlierNotes = join(projectFolder, OLD, "UPGRADE-NOTES.md");
  writeFileSync(earlierNotes, "Owner annotations from the first import.\n");
  writeFileSync(join(source, "ledger.txt"), "updated ledger after stopping");
  const later = join(projectFolder, LATER);
  mkdirSync(later);
  writeFileSync(join(later, ".murage-copy-9-9"), "owner's later draft");
  const all = groups(), record = all.find(entry => entry.id === project.id);
  const root = lstatSync(projectFolder), target = lstatSync(join(projectFolder, OLD));
  record.projectModel = 2;
  record.oldFiles = { root: projectFolder, rootId: `${root.dev}:${root.ino}`, name: OLD, made: true, targetId: `${target.dev}:${target.ino}` };
  const laterStat = lstatSync(later);
  record.oldFiles.later = { name: LATER, made: true, targetId: `${laterStat.dev}:${laterStat.ino}` };
  writeFileSync(join(fixture.info.dataDir, "groups.json"), JSON.stringify(all));
  await fixture.restart(); await secret();
  const finished = () => groups().find(entry => entry.id === project.id)?.filesMergedAt;
  await expect.poll(() => typeof finished(), { timeout: 15_000 }).toBe("number");
  expect([tree(projectFolder), readFileSync(earlierNotes, "utf8")]).toEqual([
    [
      `${LATER}/.murage-copy-9-9 = owner's later draft`,
      `${LATER}/Ledger worker/ledger.txt = updated ledger after stopping`,
      `${OLD}/Ledger worker/ledger.txt = first saved ledger`,
    ].sort(),
    "Owner annotations from the first import.\n",
  ]);
}, 75_000);
