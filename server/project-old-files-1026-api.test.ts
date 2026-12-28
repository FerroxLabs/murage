// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 project update steps 4-5 (design r4 7.2, 7.3, 7.5 file rows). Owners: copy step + oldFiles/filesMergedAt = q1026-proj-core; the
// "Connect the drive" line = q1026-proj-ui; rulings = MAIN. Entry: a real boot of the server on a prepared data folder, as 1.0.25 left it: projects
// made through the legacy PATCH {channelProject} route, member desk threads (channelProjectDesk) written into bots.json while the server is stopped,
// and files in each desk's own folder. Nothing here calls the copy step directly.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>, base: string, modelId: string;
async function setup(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const json = await response.json().catch(() => null) as any;
  if (response.status > 299) throw new Error(`setup: ${method} ${path} answered ${response.status} ${JSON.stringify(json)}`);
  return json;
}
const secret = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
const data = (...parts: string[]) => join(fixture.info.dataDir, ...parts);
const groups = () => JSON.parse(readFileSync(data("groups.json"), "utf8")) as any[];
const group = (id: string) => groups().find(g => g.id === id);
/** Every path under a folder with its bytes ("link" for a link), sorted. */
const tree = (root: string): string[] => !existsSync(root) ? [] : readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map(rel => {
  const stat = lstatSync(join(root, rel));
  const name = rel.replaceAll(sep, "/");
  return stat.isSymbolicLink() ? `${name} link` : stat.isDirectory() ? `${name}/` : `${name} = ${readFileSync(join(root, rel), "utf8")}`;
}).sort();
/** Soft wait for the step to finish (it runs after boot): never throws, so a base without the step fails at the row's own assertion. */
async function settled(ids: string[]) {
  for (let i = 0; i < 1000 && ids.some(id => group(id)?.filesMergedAt === undefined); i++) await new Promise(r => setTimeout(r, 100));
}

const bots: Record<string, string> = {};
const project: Record<string, { id: string; folder: string }> = {};
const desks: { bot: string; threadId: string; title: string; groupId: string; files: Record<string, string>; link?: string }[] = [];
async function oldProject(key: string, members: string[], folder = join(base, key)) {
  const room = (await setup("POST", "/api/groups", { name: key, memberIds: members.map(m => bots[m]), setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[members[0]!] } } })).group;
  await setup("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: key } });
  mkdirSync(folder, { recursive: true });
  await setup("PATCH", `/api/groups/${room.id}`, { cwd: folder });
  project[key] = { id: room.id, folder };
}
const OLD = "From before the update";
const STAGE = ".murage-copy-k8Bm2n";
let answeredWhileCopying = false, killedMidCopy = false, stagedAtKill = "", stagedBeforeKill = false, editedNotes = "";

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { syncBuiltinESMExports } = await import("node:module");
    const gate = path.join(process.env.MURAGE_DATA_DIR, "hold-old-files-link");
    const original = fs.promises.link;
    fs.promises.link = async (from, to) => {
      if (fs.existsSync(gate) && to.split(path.sep).includes("killed")) {
        fs.writeFileSync(gate, from);
        await new Promise(() => {});
      }
      return original(from, to);
    };
    syncBuiltinESMExports();
  ` });
  await secret();
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "p04a-")));
  modelId = (await setup("GET", "/api/instances")).instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  // two bots with one name (each gets its id), one whose name looks like neither, one with two desks of one title
  for (const [key, name] of [["boris1", "Boris"], ["boris2", "boris"], ["ann", "Ann"], ["solo", "Solo"]]) bots[key!] = (await setup("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: modelId } })).bot.id;
  await oldProject("copy", ["boris1", "boris2", "ann"]);
  writeFileSync(join(project.copy!.folder, "same.txt"), "owner's own");
  await oldProject("nocopy", ["solo"], join(base, "drive", "nocopy"));
  await oldProject("taken", ["solo"]);
  mkdirSync(join(project.taken!.folder, OLD)); writeFileSync(join(project.taken!.folder, OLD, "mine.txt"), "owner kept this");
  await oldProject("moved", ["solo"]);
  await oldProject("adopt", ["solo"]);
  for (const key of ["linked", "make", "resume", "busy", "sublinked", "unstamped", "stage-replaced", "payload-replaced", "killed"]) await oldProject(key, ["solo"]);
  const g = (k: string) => project[k]!.id;
  desks.push(
    { bot: "boris1", threadId: "desk-b1", title: "Desk", groupId: g("copy"), files: { "same.txt": "from boris one", "sub/a.md": "a", ".git/HEAD": "ref", "node_modules/x.js": "x", ".claude/state.json": "{}" }, link: "same.txt" },
    { bot: "boris2", threadId: "desk-b2", title: "Desk", groupId: g("copy"), files: { "same.txt": "from boris two" } },
    { bot: "ann", threadId: "desk-a1", title: "Notes", groupId: g("copy"), files: { "n.txt": "first notes" } },
    { bot: "ann", threadId: "desk-a2", title: "notes", groupId: g("copy"), files: { "n.txt": "second notes" } },
    { bot: "solo", threadId: "desk-s0", title: "Empty", groupId: g("nocopy"), files: { ".git/HEAD": "ref" } },
    { bot: "solo", threadId: "desk-s1", title: "T", groupId: g("taken"), files: { "t.txt": "taken desk" } },
    { bot: "solo", threadId: "desk-s2", title: "M", groupId: g("moved"), files: { "m.txt": "moved desk" } },
    { bot: "solo", threadId: "desk-s3", title: "A", groupId: g("adopt"), files: { "a.txt": "adopt desk" } },
    { bot: "solo", threadId: "desk-s4", title: "L", groupId: g("linked"), files: { "l.txt": "linked desk" } },
    { bot: "solo", threadId: "desk-s5", title: "K", groupId: g("make"), files: { "k.txt": "make desk" } },
    { bot: "solo", threadId: "desk-s6", title: "R", groupId: g("resume"), files: { "r1.txt": "one", "r2.txt": "two", ".murage-copy-mine": "a desk file with the temp prefix" } },
    { bot: "solo", threadId: "desk-s7", title: "B", groupId: g("busy"), files: Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`f/${i}.txt`, `busy ${i}`])) },
    { bot: "solo", threadId: "desk-s8", title: "S", groupId: g("sublinked"), files: { "s.txt": "sublinked desk" } },
    { bot: "solo", threadId: "desk-s9", title: "U", groupId: g("unstamped"), files: { "u.txt": "unstamped desk" } },
    { bot: "solo", threadId: "desk-sr", title: "R", groupId: g("stage-replaced"), files: { "draft.txt": "saved desk" } },
    { bot: "solo", threadId: "desk-pr", title: "R", groupId: g("payload-replaced"), files: { "draft.txt": "saved desk" } },
    { bot: "solo", threadId: "desk-sa", title: "K", groupId: g("killed"), files: Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`f/${i}.txt`, `killed ${i}`])) },
  );
  await fixture.stop();
  const file = data("bots.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  const list: any[] = Array.isArray(saved) ? saved : saved.bots;
  for (const desk of desks) {
    const bot = list.find(b => b.id === bots[desk.bot]);
    bot.tasks = [...(bot.tasks ?? []), { ...structuredClone(bot.tasks[0]), threadId: desk.threadId, title: desk.title, createdAt: 1, channelProjectDesk: { groupId: desk.groupId } }];
    const root = data("workspaces", bots[desk.bot]!, "threads", desk.threadId);
    for (const [rel, text] of Object.entries(desk.files)) { mkdirSync(join(root, rel, ".."), { recursive: true }); writeFileSync(join(root, rel), text); }
    if (desk.link) symlinkSync(join(root, desk.link), join(root, "link"));
  }
  writeFileSync(file, JSON.stringify(saved));
  // the drive of "nocopy" is not connected; "moved" was reserved in its old folder by an earlier start, then the owner changed the project folder
  rmSync(join(base, "drive"), { recursive: true, force: true });
  const all = groups(), moved = all.find(x => x.id === g("moved"));
  const stat = lstatSync(moved.cwd);
  moved.oldFiles = { root: moved.cwd, rootId: `${stat.dev}:${stat.ino}`, name: OLD, made: true }; mkdirSync(join(moved.cwd, OLD));
  moved.cwd = join(base, "moved-new"); mkdirSync(moved.cwd); moved.projectModel = 2;
  // "adopt" was killed after its reservation was saved and its folder made, before made: true; the folder is empty
  const adopt = all.find(x => x.id === g("adopt")), astat = lstatSync(adopt.cwd);
  adopt.oldFiles = { root: adopt.cwd, rootId: `${astat.dev}:${astat.ino}`, name: OLD, made: false }; mkdirSync(join(adopt.cwd, OLD)); adopt.projectModel = 2;
  // killed states (design 7.5 kill rows), each written as the interrupted pass leaves it:
  const seed = (key: string, made: boolean) => { const x = all.find(y => y.id === g(key)), st = lstatSync(x.cwd); x.oldFiles = { root: x.cwd, rootId: `${st.dev}:${st.ino}`, name: OLD, made }; x.projectModel = 2; return x.cwd as string; };
  // "linked": a link to another folder was put in place of the reserved folder; that folder holds a file with the temp prefix
  mkdirSync(join(base, "elsewhere")); writeFileSync(join(base, "elsewhere", ".murage-copy-9-9"), "not ours"); symlinkSync(join(base, "elsewhere"), join(seed("linked", true), OLD));
  // "make": killed after the reservation was saved and before the folder was made
  seed("make", false);
  // "resume": interrupted copy with one file placed; this numeric prefix match is the owner’s file.
  const resumed = join(seed("resume", true), OLD, "Solo"); mkdirSync(resumed, { recursive: true }); writeFileSync(join(resumed, "r1.txt"), "one"); writeFileSync(join(resumed, ".murage-copy-1-1"), "owner draft");
  // "sublinked": a link to another folder sits where a bot's folder inside the reserved folder goes
  mkdirSync(join(base, "elsewhere2")); const sub = join(seed("sublinked", true), OLD); mkdirSync(sub); symlinkSync(join(base, "elsewhere2"), join(sub, "Solo"));
  // "unstamped": killed after step 4 (every file and the notes placed) and before filesMergedAt was saved
  const done = join(seed("unstamped", true), OLD);
  mkdirSync(join(done, "Solo"), { recursive: true });
  writeFileSync(join(done, "Solo", "u.txt"), "unstamped desk");
  editedNotes = `# Files from before the update\n\n## Copied from\n- Solo: ${data("workspaces", bots.solo!, "threads", "desk-s9")}\n\nMy edits to the interrupted import notes.\n`;
  writeFileSync(join(done, "UPGRADE-NOTES.md"), editedNotes);
  const stage = join(seed("stage-replaced", true), OLD, STAGE);
  mkdirSync(stage, { recursive: true });
  const stageStat = lstatSync(stage);
  all.find(x => x.id === g("stage-replaced")).oldFiles.staging = { name: STAGE, id: `${stageStat.dev}:${stageStat.ino}` };
  renameSync(stage, join(base, "old-stage"));
  mkdirSync(stage);
  writeFileSync(join(stage, ".murage-copy-9-9"), "owner's replacement draft");
  writeFileSync(join(stage, "payload"), "owner's replacement payload");
  const replacedPayload = join(seed("payload-replaced", true), OLD, STAGE);
  mkdirSync(replacedPayload, { recursive: true });
  const dirStat = lstatSync(replacedPayload);
  const payload = join(replacedPayload, "payload");
  writeFileSync(payload, "the migration's old payload");
  const payloadStat = lstatSync(payload);
  all.find(x => x.id === g("payload-replaced")).oldFiles.staging = {
    name: STAGE, id: `${dirStat.dev}:${dirStat.ino}`, payloadId: `${payloadStat.dev}:${payloadStat.ino}:${payloadStat.birthtimeMs}`,
  };
  renameSync(payload, join(base, "held-original-payload"));
  writeFileSync(payload, "the owner's replacement payload");
  writeFileSync(join(replacedPayload, ".murage-copy-x"), "the owner's prefix-matching draft");
  writeFileSync(data("groups.json"), JSON.stringify(all));
  const gate = data("hold-old-files-link");
  writeFileSync(gate, "");
  await fixture.restart(); await secret();
  // "busy" (1500 files) is copied last: an owner request is answered while it is still being copied (design 7.3 "Slow")
  for (let i = 0; i < 400 && group(g("busy"))?.filesMergedAt === undefined; i++) {
    const answered = (await fetch(`${fixture.info.url}/api/bots`, { headers })).status;
    if (answered === 200 && group(g("busy"))?.filesMergedAt === undefined && existsSync(join(project.busy!.folder, OLD))) answeredWhileCopying = true;
  }
  // "killed" (1500 files, copied after "busy"): the running server is stopped in the middle of its copy, then started again
  // the same probe while "killed" is being copied: an owner request answered with its copy started and not finished
  for (let i = 0; i < 2000 && !stagedAtKill; i++) {
    const answered = (await fetch(`${fixture.info.url}/api/bots`, { headers })).status;
    if (answered === 200 && existsSync(join(project.killed!.folder, OLD, "Solo")) && group(g("killed"))?.filesMergedAt === undefined) answeredWhileCopying = true;
    stagedAtKill = readFileSync(gate, "utf8");
    if (group(g("killed"))?.filesMergedAt !== undefined) break;
  }
  stagedBeforeKill = Boolean(stagedAtKill && existsSync(stagedAtKill));
  const gone = new Promise(resolve => fixture.child.once("exit", resolve));
  fixture.child.kill("SIGKILL");
  await gone;
  rmSync(gate);
  killedMidCopy = existsSync(join(project.killed!.folder, OLD, "Solo")) && group(g("killed"))?.filesMergedAt === undefined && tree(join(project.killed!.folder, OLD, "Solo", "f")).length < 1500;
  await fixture.restart(); await secret();
  await settled(Object.values(project).filter(p => p !== project.linked && p !== project.sublinked).map(p => p.id));
}, 240_000);
afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

const copied = () => tree(join(project.copy!.folder, OLD)).filter(line => !line.startsWith("UPGRADE-NOTES.md"));
const id8 = (k: string) => bots[k]!.slice(0, 8);

it("W-P04A-COPY: every desk file is under From before the update/<Bot>/ once, on its fixed path; skipped things are named; the owner's file is untouched", () => {
  const notes = existsSync(join(project.copy!.folder, OLD, "UPGRADE-NOTES.md")) ? readFileSync(join(project.copy!.folder, OLD, "UPGRADE-NOTES.md"), "utf8") : "";
  expect([copied(), readFileSync(join(project.copy!.folder, "same.txt"), "utf8"), [".git", "node_modules", ".claude", "link (link, not followed)"].map(s => notes.includes(s)), group(project.copy!.id)?.oldFiles?.made, typeof group(project.copy!.id)?.filesMergedAt]).toEqual([[
    "Ann/", "Ann/Notes [desk-a1]/", "Ann/Notes [desk-a1]/n.txt = first notes", "Ann/notes [desk-a2]/", "Ann/notes [desk-a2]/n.txt = second notes",
    `Boris [${id8("boris1")}]/`, `Boris [${id8("boris1")}]/same.txt = from boris one`, `Boris [${id8("boris1")}]/sub/`, `Boris [${id8("boris1")}]/sub/a.md = a`,
    `boris [${id8("boris2")}]/`, `boris [${id8("boris2")}]/same.txt = from boris two`,
  ].sort(), "owner's own", [true, true, true, true], true, "number"]);
});

it("W-P04A-NOCOPY: desks holding only skipped things and a folder that is not connected: done at once, nothing is made", () => {
  expect([typeof group(project.nocopy!.id)?.filesMergedAt, group(project.nocopy!.id)?.oldFiles, existsSync(project.nocopy!.folder)]).toEqual(["number", undefined, false]);
});

it("W-P04A-TAKEN: the owner's own non-empty From before the update is never used: the copy goes to the next free name", () => {
  expect([tree(join(project.taken!.folder, OLD)), tree(join(project.taken!.folder, `${OLD} 2`)).filter(l => !l.startsWith("UPGRADE")), group(project.taken!.id)?.oldFiles?.name])
    .toEqual([["mine.txt = owner kept this"], ["Solo/", "Solo/t.txt = taken desk"], `${OLD} 2`]);
});

it("W-P04A-ROOT: a project folder changed after the reservation never re-aims the copy", () => {
  const moved = project.moved!;
  expect([tree(join(moved.folder, OLD)).filter(l => !l.startsWith("UPGRADE")), tree(join(base, "moved-new")), typeof group(moved.id)?.filesMergedAt])
    .toEqual([["Solo/", "Solo/m.txt = moved desk"], [], "number"]);
});

it("W-P04A-ADOPT: killed after the folder was made and before made: true, the empty folder is adopted, not a second one", () => {
  const adopt = project.adopt!;
  expect([tree(join(adopt.folder, OLD)).filter(l => !l.startsWith("UPGRADE")), existsSync(join(adopt.folder, `${OLD} 2`)), group(adopt.id)?.oldFiles?.made]).toEqual([["Solo/", "Solo/a.txt = adopt desk"], false, true]);
});

it("W-P04A-LINKED: a link put in place of the reserved folder is never written through: the other folder is untouched and the copy stays owed", () => {
  expect([tree(join(base, "elsewhere")), group(project.linked!.id)?.filesMergedAt]).toEqual([[".murage-copy-9-9 = not ours"], undefined]);
});

it("W-P04A-MAKE-RESUME: killed before the folder was made, and in the middle of the copy: the next start ends in the uninterrupted state", () => {
  const notes = existsSync(join(project.resume!.folder, OLD, "UPGRADE-NOTES.md")) ? readFileSync(join(project.resume!.folder, OLD, "UPGRADE-NOTES.md"), "utf8") : "";
  expect([tree(join(project.make!.folder, OLD)).filter(l => !l.startsWith("UPGRADE")), tree(join(project.resume!.folder, OLD)).filter(l => !l.startsWith("UPGRADE")), notes.includes("Solo/.murage-copy-mine")])
    .toEqual([["Solo/", "Solo/k.txt = make desk"], ["Solo/", "Solo/.murage-copy-1-1 = owner draft", "Solo/r1.txt = one", "Solo/r2.txt = two"], true]);
});

it("W-P04A-BUSY: the server answers owner requests while a large desk is still being copied, and the copy finishes", () => {
  expect([answeredWhileCopying, tree(join(project.busy!.folder, OLD, "Solo", "f")).length, typeof group(project.busy!.id)?.filesMergedAt]).toEqual([true, 1500, "number"]);
});

it("W-P04A-SUBLINKED: a link inside the reserved folder is never written through: the other folder is untouched and the copy stays owed", () => {
  expect([tree(join(base, "elsewhere2")), group(project.sublinked!.id)?.filesMergedAt]).toEqual([[], undefined]);
});

it("W-P04A-KILLED: killed during the copy, and after the copy before its stamp: the next start ends in the uninterrupted state", () => {
  const killed = tree(join(project.killed!.folder, OLD));
  expect([killedMidCopy, stagedBeforeKill, existsSync(stagedAtKill), killed.filter(l => /^Solo\/f\/(\d+)\.txt = killed \1$/.test(l)).length,
    killed.filter(l => l.includes(".murage-copy-")), typeof group(project.killed!.id)?.filesMergedAt,
    tree(join(project.unstamped!.folder, OLD)).filter(l => !l.startsWith("UPGRADE")), readFileSync(join(project.unstamped!.folder, OLD, "UPGRADE-NOTES.md"), "utf8").includes("Solo: "), typeof group(project.unstamped!.id)?.filesMergedAt])
    .toEqual([true, true, false, 1500, [], "number", ["Solo/", "Solo/u.txt = unstamped desk"], true, "number"]);
});

it("W-P04-OWNER-NOTES: restarting the last step preserves the owner's edited notes byte for byte", () => {
  expect(readFileSync(join(project.unstamped!.folder, OLD, "UPGRADE-NOTES.md"), "utf8")).toBe(editedNotes);
});

it("W-P04-STAGE-REPLACED: recovery preserves files in a replacement staging directory", () => {
  expect(tree(join(project["stage-replaced"]!.folder, OLD)).filter(line => !line.startsWith("UPGRADE-NOTES.md = "))).toEqual([
    `${STAGE}/`, `${STAGE}/.murage-copy-9-9 = owner's replacement draft`, `${STAGE}/payload = owner's replacement payload`,
    "Solo/", "Solo/draft.txt = saved desk",
  ].sort());
});

it("W-P04-PAYLOAD-REPLACED: an owner's file in the former payload slot survives the real boot recovery", () => {
  const root = join(project["payload-replaced"]!.folder, OLD);
  expect({
    payload: existsSync(join(root, STAGE, "payload")) && readFileSync(join(root, STAGE, "payload"), "utf8"),
    draft: existsSync(join(root, STAGE, ".murage-copy-x")) && readFileSync(join(root, STAGE, ".murage-copy-x"), "utf8"),
    imported: existsSync(join(root, "Solo", "draft.txt")) && readFileSync(join(root, "Solo", "draft.txt"), "utf8"),
  }).toEqual({ payload: "the owner's replacement payload", draft: "the owner's prefix-matching draft", imported: "saved desk" });
});

it("W-P04A-RERUN: a second start changes nothing: same files, same record, no second folder", async () => {
  const before = [tree(project.copy!.folder), JSON.stringify(groups().map(g => [g.id, g.oldFiles, g.filesMergedAt]))];
  await fixture.restart(); await secret(); await new Promise(r => setTimeout(r, 1500));
  expect([tree(project.copy!.folder), JSON.stringify(groups().map(g => [g.id, g.oldFiles, g.filesMergedAt]))]).toEqual(before);
}, 60_000);

