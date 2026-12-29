// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P09 Duplicate as template (design r4 6.7 g, R10): a new project with the same Instructions, members and Advanced values;
// no threads, no memory, no usage and a fresh folder; a name clash becomes "<name> (2)"; it survives a restart.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
let fixture: VerificationServer, headers: Record<string, string>, home: string;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const signIn = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `
    const { default: fs, writeFileSync } = await import('node:fs'), { join } = await import('node:path');
    const { dataDirLeasePaths } = await import(${JSON.stringify(new URL("../electron/data-dir-lease.mjs", import.meta.url).href)});
    const { canonicalDataDir } = dataDirLeasePaths(process.env.MURAGE_DATA_DIR);
    const gate = join(canonicalDataDir, 'interrupt-copy');
    const rename = fs.renameSync;
    fs.renameSync = function (from, to) {
      if (to === join(canonicalDataDir, 'groups.json') && fs.existsSync(gate)
          && JSON.parse(fs.readFileSync(from, 'utf8')).some(group => group.id === 'lake-copy')) {
        writeFileSync(gate, 'publishing');
        process.kill(process.pid, 'SIGKILL');
      }
      return rename.call(this, from, to);
    };
    (await import('node:module')).syncBuiltinESMExports();
    writeFileSync(join(process.env.MURAGE_DATA_DIR, 'fixture-home'), process.env.HOME);
  ` });
  home = realpathSync(readFileSync(join(fixture.info.dataDir, "fixture-home"), "utf8"));
  await signIn();
}, 30000);
afterAll(async () => { await fixture?.close(); });

const groups = async () => (await api("GET", "/api/bots?messages=0")).body.groups as any[];
// what the owner sees of a project: its room record and its page
async function look(groupId: string) {
  const group = (await groups()).find((g) => g.id === groupId);
  if (!group) return null;
  const page = (await api("GET", `/api/groups/${groupId}/project`)).body;
  const s = page.settings;
  return { name: group.name, members: [...group.memberIds].sort(), cwd: group.cwd ?? null, threads: (group.tasks ?? []).map((t: any) => t.title).sort(),
    lead: s.leadBotId, mode: s.mode, parts: s.parts, parallelCards: s.parallelCards, workProfile: s.workProfile, runState: s.runState, workRoots: s.workRoots.map((r: any) => r.path),
    rules: page.brief?.rules ?? null, summary: page.brief?.summary ?? null, doneMeans: page.brief?.doneMeans ?? null };
}

it("W-P09-TEMPLATE: a fresh folder, available members and app and link references only, or no copy if the folder cannot be made", { timeout: 120_000 }, async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const members: string[] = [];
  for (const name of ["Reed", "Blue"]) {
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } });
    expect(made.status).toBe(201);
    members.push(made.body.bot.id);
  }
  const folder = mkdtempSync(join(home, "source-"));
  writeFileSync(join(folder, "local.txt"), "Keep this here");
  const made = await api("POST", "/api/projects", { clientId: "lake", name: "Lake", purpose: "Lake study", mode: "bots", members, folder });
  expect(made.status).toBe(200);
  const refs = [{ kind: "link", url: "https://example.org/study" }, { kind: "app", toolkit: "calendar", label: "Calendar" }];
  const sources = [...refs, { kind: "file", path: "local.txt" }];
  expect((await api("PUT", "/api/groups/lake/project/sources", { previous: [], sources })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${members[1]}`, { hidden: true })).status).toBe(200);
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  const scope = async (id: string) => {
    let room: string | undefined;
    await expect.poll(() => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try { room = db.prepare("SELECT id FROM memory_scopes WHERE kind='room' AND owner_key=?").get(id)?.id as string | undefined; }
      finally { db.close(); }
      return room;
    }, { timeout: 30_000 }).toBeTruthy();
    return room;
  };
  const note = "The lake survey starts in May.";
  const saved = await api("POST", "/api/memory/action", { action: "remember", scopeId: await scope("lake"), text: note, actionId: "lake-survey" });
  expect(saved.status).toBe(200);
  const memory = async (id: string) => {
    const list = await api("POST", "/api/memory/action", { action: "list", scopeId: await scope(id), state: "active", view: "recent" });
    expect(list.status).toBe(200);
    return list.body.records.map((row: any) => row.text);
  };
  expect(await memory("lake")).toContain(note);
  const duplicate = (clientId: string) => api("POST", "/api/groups/lake/project/duplicate", { clientId });
  const parent = join(home, "Murage Projects");
  writeFileSync(parent, "Owner file", { flag: "wx" });
  const failed = await duplicate("blocked");
  const blocked = { status: failed.status, explained: failed.body?.error, absent: (await api("GET", "/api/groups/blocked/project")).status, intact: readFileSync(parent, "utf8") };
  rmSync(parent);
  const target = join(parent, "Lake (2)");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "mine"), "Owner file");
  // Stop after the database commit, just before the first roster write becomes visible.
  const gate = join(fixture.info.dataDir, "interrupt-copy");
  writeFileSync(gate, "1");
  const first = await duplicate("lake-copy").then(r => r.status, () => "killed");
  expect.soft(readFileSync(gate, 'utf8')).toBe('publishing');
  rmSync(gate);
  const before = JSON.parse(readFileSync(join(fixture.info.dataDir, "groups.json"), "utf8")).some((g: any) => g.id === "lake-copy");
  await fixture.restart(); await signIn();
  const recovered = (await groups()).find(g => g.id === "lake-copy");
  expect.soft({ first, before, refs: recovered?.channelProject?.sources, roots: (await look("lake-copy"))?.workRoots.length })
    .toEqual({ first: "killed", before: false, refs, roots: 1 });
  expect((await api("PUT", "/api/groups/lake/project/sources", { previous: sources, sources: [] })).status).toBe(200);
  const retry = await duplicate("lake-copy");
  await fixture.restart(); await signIn();
  const copy = await look("lake-copy");
  const path = copy?.workRoots[0];
  const listed = (await groups()).find(g => g.id === "lake-copy");
  const notes = copy ? await memory("lake-copy") : null;
  expect(await memory("lake")).toContain(note);
  expect((await api("PATCH", `/api/bots/${members[0]}`, { hidden: true })).status).toBe(200);
  const nobody = await duplicate("empty-copy");
  const activity = await api("GET", "/api/groups/lake-copy/activity");
  expect({ blocked, notes, nobody: [nobody.status, await look("empty-copy")], retry: retry.status, history: [activity.status, JSON.stringify(activity.body).includes("example.org")], members: copy?.members, sources: listed?.channelProject?.sources,
    fresh: !!path && path !== target && path !== folder && existsSync(path) && !readdirSync(path).length,
    folders: readdirSync(parent).length, intact: readFileSync(join(target, "mine"), "utf8") })
    .toEqual({ notes: [], nobody: [400, null], blocked: { status: 400, explained: "The project folder could not be created.", absent: 404, intact: "Owner file" }, retry: 200, history: [200, false], members: [members[0]], sources: refs,
      fresh: true, folders: 2, intact: "Owner file" });
});

it("W-P09-DUP: Duplicate as template copies Instructions, members and Advanced values into a new project with no threads and a fresh folder, names a clash, and survives a restart", { timeout: 120_000 }, async () => {
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = async (name: string) => {
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } }); expect(made.status).toBe(201);
    await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false });
    return made.body.bot.id as string;
  };
  const karl = await bot("Karl"), millie = await bot("Millie");
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "dup-src-")));
  const made = await api("POST", "/api/projects", { clientId: "novel", name: "Novel", purpose: "Write the novel", mode: "goal", members: [karl, millie], leadBotId: karl, folder });
  expect(made.status).toBe(200);
  const novel = made.body.group.id as string;
  // the owner's own Instructions and Advanced values on the source
  let page = (await api("GET", `/api/groups/${novel}/project`)).body;
  expect((await api("PATCH", `/api/groups/${novel}/project/brief`, { expectedVersion: page.brief.version, summary: "A crime novel", doneMeans: "Twelve chapters", rules: "Write in British English." })).status).toBe(200);
  expect((await api("PATCH", `/api/groups/${novel}/project/settings`, { expectedRevision: page.settings.revision, parallelCards: 2, parts: { digest: true } })).status).toBe(200);
  page = (await api("GET", `/api/groups/${novel}/project`)).body;
  expect((await api("PATCH", `/api/groups/${novel}/project/work-profile`, { expectedRevision: page.settings.revision, workProfile: "auto-in-roots" })).status).toBe(200);
  expect((await api("PATCH", `/api/groups/${novel}`, { cwd: folder })).status).toBe(200);
  expect((await api("POST", `/api/groups/${novel}/tasks`, { title: "Chapter three", botId: karl })).status).toBe(201);
  const sourceBefore = await look(novel);

  const first = await api("POST", `/api/groups/${novel}/project/duplicate`, { clientId: "novel-copy" });
  const second = await api("POST", `/api/groups/${novel}/project/duplicate`, { clientId: "novel-copy-2" });
  const retry = await api("POST", `/api/groups/${novel}/project/duplicate`, { clientId: "novel-copy" });
  const template = { members: [karl, millie].sort(), cwd: null, threads: ["Project"], lead: karl, mode: "conversation", parts: sourceBefore!.parts, parallelCards: 2, workProfile: "auto-in-roots",
    runState: "running", rules: "Write in British English.", summary: "A crime novel", doneMeans: "Twelve chapters" };
  const seen = async () => ({ answers: [first.status, second.status, retry.status], copy: await look("novel-copy"), next: await look("novel-copy-2"), source: await look(novel),
    projects: (await groups()).filter((g) => !g.dm && g.name.startsWith("Novel")).map((g) => g.name).sort() });
  const expected = { answers: [200, 200, 200], copy: { name: "Novel (2)", workRoots: [join(home, "Murage Projects", "Novel (2)")], ...template }, next: { name: "Novel (3)", workRoots: [join(home, "Murage Projects", "Novel (3)")], ...template }, source: sourceBefore,
    projects: ["Novel", "Novel (2)", "Novel (3)"] };
  expect(sourceBefore).toMatchObject({ cwd: folder, threads: ["Chapter three", "Project"], parallelCards: 2, workProfile: "auto-in-roots", workRoots: [folder], parts: { digest: true } });
  expect(await seen()).toEqual(expected);
  await fixture.restart(); await signIn();
  expect(await seen()).toEqual(expected);
  // the source's own id is never taken as the copy's
  expect((await api("POST", `/api/groups/novel/project/duplicate`, { clientId: "novel" })).status).toBe(409);
});

it("W-P09-DUP-FORGET: Instructions the owner asked Murage to forget are not copied, and a summary of only spaces still duplicates", { timeout: 120_000 }, async () => {
  const marker = "A forgettable line about the harbour ledger";
  const model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const made = await api("POST", "/api/bots", { name: "Ada", modelSelection: { instanceId: "verification", model } }); expect(made.status).toBe(201);
  const ada = made.body.bot.id as string;
  await api("PATCH", `/api/bots/${ada}`, { computer: "off", browser: false, composio: false });
  const create = async (clientId: string, name: string) => { const r = await api("POST", "/api/projects", { clientId, name, purpose: name, mode: "bots", members: [ada] }); expect(r.status).toBe(200); return r.body.group as { id: string; threadId: string }; };
  const brief = async (id: string, fields: Record<string, string>) => {
    const page = (await api("GET", `/api/groups/${id}/project`)).body;
    expect((await api("PATCH", `/api/groups/${id}/project/brief`, { expectedVersion: page.brief.version, ...fields })).status).toBe(200);
  };
  // a brief that quotes words the owner then forgets, through the real Forget of the message they came from
  const ledger = await create("ledger", "Ledger");
  await brief(ledger.id, { summary: marker, doneMeans: marker, rules: marker });
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
  expect((await api("POST", `/api/groups/${ledger.id}/messages`, { threadId: ledger.threadId, text: marker, sendId: "dup-forget-source" })).status).toBe(202);
  let sourceId: string | undefined;
  await expect.poll(async () => (sourceId = (await api("GET", `/api/threads/${ledger.threadId}/messages?limit=100`)).body?.messages?.find((m: any) => m.role === "user" && m.text === marker)?.id), { timeout: 15_000 }).toBeTruthy();
  expect((await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${ledger.threadId}:${sourceId}` })).status).toBe(200);
  expect(JSON.stringify((await api("GET", `/api/groups/${ledger.id}/project`)).body)).not.toContain(marker);
  // a fresh brief whose summary the owner cleared to spaces
  const blank = await create("blank", "Blank");
  await brief(blank.id, { summary: "   ", rules: "Keep receipts." });

  const forgotten = await api("POST", `/api/groups/${ledger.id}/project/duplicate`, { clientId: "ledger-copy" });
  const spaces = await api("POST", `/api/groups/${blank.id}/project/duplicate`, { clientId: "blank-copy" });
  const copy = (await api("GET", "/api/groups/ledger-copy/project")).body;
  const listed = (await groups()).find((g) => g.id === "ledger-copy");
  // withheld Instructions copy as empty ones, never as the copy's name (MAIN :28684); the readable brief above is the control
  expect({ forgotten: forgotten.status, quotes: JSON.stringify([copy, listed, forgotten.body]).includes(marker), withheld: { rules: copy.brief?.rules ?? null, bulletin: listed?.bulletin ?? null },
    spaces: spaces.status, blank: await look("blank-copy").then((c) => c && { name: c.name, rules: c.rules }) })
    .toEqual({ forgotten: 200, quotes: false, withheld: { rules: "", bulletin: "" }, spaces: 200, blank: { name: "Blank (2)", rules: "Keep receipts." } });
});
