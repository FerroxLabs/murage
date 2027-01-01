// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P09 Move (design r4 6.7 b): a thread goes to another project in one groups.json write with the same thread id, so its messages
// come with it; its kept engine is retired; Main, a working thread and a thread whose bot is not in the other project stay where they are.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const signIn = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };

const groups = async () => (await api("GET", "/api/bots?messages=0")).body.groups as any[];
const label: Record<string, string> = {};
// where each named thread is listed: the projects whose tasks hold it
const where = async (...titles: string[]) => { const all = await groups(); return Object.fromEntries(titles.map((title) => [title, all.filter((g) => (g.tasks ?? []).some((t: any) => t.title === title)).map((g) => label[g.id] ?? "another room").sort()])); };
async function idle(groupId: string) {
  for (let i = 0; i < 200; i++) { if (!(await groups()).find((g) => g.id === groupId)?.working) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error("project never went idle");
}
async function send(groupId: string, threadId: string, text: string) {
  await idle(groupId);
  expect((await api("POST", `/api/groups/${groupId}/tasks/${threadId}?messages=0`)).status).toBe(200);
  const sent = await api("POST", `/api/groups/${groupId}/messages`, { text, threadId });
  expect(`${sent.status} ${sent.status === 202 ? "" : JSON.stringify(sent.body)}`).toBe("202 ");
}
// the engine session that served the turn whose prompt holds this word: the id the process was started on (--resume or
// --session-id). A kept (warm) engine serves a later turn in the same process, so its argv is the first turn's and the
// session is read from the process, not from whether this turn's argv says --resume.
async function turnOf(word: string) {
  for (let i = 0; i < 200; i++) {
    const line = (() => { try { return readFileSync(fixture.fixtureDumpLogPath, "utf8"); } catch { return ""; } })().split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((d) => JSON.stringify(d.prompt).includes(word));
    const flag = (argv: string[], name: string) => { const at = argv.indexOf(name); return at === -1 ? undefined : argv[at + 1]; };
    if (line) return { pid: line.pid as number, resumed: flag(line.argv, "--resume") !== undefined, session: (flag(line.argv, "--resume") ?? flag(line.argv, "--session-id")) as string | undefined };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no turn for ${word}`);
}

// warm: a kept engine serves the next turn of its thread in the same process (the default). cold (features.warmS2r=false):
// every turn starts a new process, so the thread that stays takes the --resume launch and the moved thread's stored session is read.
describe.each([["warm", { launch: "same process" }], ["cold", { launch: "new process with --resume" }]] as const)("%s engines", (mode, expected) => {
  beforeAll(async () => {
    // a second engine whose turns hang, so one project really is working when a move is asked
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, turnLog: { replies: ["Noted.", "Noted.", "Noted.", "Noted."] }, instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang'}};
      ${mode === "cold" ? "cfg.features={...cfg.features,warmS2r:false};" : ""}
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    await signIn();
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  it.each(["folderless", "own-folder"] as const)("W-MOVE-FOLDER/MAIN (%s): Move preserves both Main threads and drops the source folder", async (destinationKind) => {
    const folderRoot = realpathSync(mkdtempSync(join(tmpdir(), "project-move-")));
    onTestFinished(() => rmSync(folderRoot, { recursive: true, force: true }));
    const sourceFolder = join(folderRoot, "source");
    const targetFolder = join(folderRoot, "target");
    mkdirSync(sourceFolder);
    mkdirSync(targetFolder);
    writeFileSync(join(sourceFolder, "source-only.md"), "source bytes");
    writeFileSync(join(targetFolder, "destination-only.md"), "destination bytes");
    const model = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
    const created = await api("POST", "/api/bots", { name: "Reader " + destinationKind, modelSelection: { instanceId: "verification", model } });
    expect(created.status).toBe(201);
    const bot = created.body.bot.id;
    const project = async (label: string, folder?: string) => {
      const result = await api("POST", "/api/projects", { clientId: destinationKind + "-" + label, purpose: label, mode: "chat", members: [bot], leadBotId: bot, ...(folder ? { folder } : {}) });
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      return result.body.group;
    };
    const source = await project("Source", sourceFolder);
    const target = await project("Destination", destinationKind === "own-folder" ? targetFolder : undefined);
    const made = await api("POST", `/api/groups/${source.id}/tasks`, { title: "Moving", botId: bot });
    expect(made.status).toBe(201);
    const task = made.body.task.threadId;
    await fixture.stop();
    const groupsFile = join(fixture.info.dataDir, "groups.json");
    const saved = JSON.parse(readFileSync(groupsFile, "utf8")) as any[];
    const oldTarget = saved.find((group) => group.id === target.id);
    // A converted channel has no synthetic Main id. Its original thread stays last even after older imports.
    const original = "old-main-" + destinationKind;
    oldTarget.tasks[0].threadId = oldTarget.threadId = original;
    const oldSource = saved.find((group) => group.id === source.id);
    oldSource.pinnedCwd = sourceFolder;
    const moving = oldSource.tasks.find((row: any) => row.threadId === task);
    moving.pinnedCwd = sourceFolder;
    moving.createdAt = oldTarget.tasks[0].createdAt - 1000;
    writeFileSync(groupsFile, JSON.stringify(saved));
    await fixture.restart();
    await signIn();
    const from = `/api/groups/${source.id}`, to = `/api/groups/${target.id}`;
    expect((await api("GET", from + "/project/files?q=source-only")).body.files).toEqual(["source-only.md"]);
    const move = await api("POST", from + `/tasks/${task}/move`, { toGroupId: target.id });
    expect(move.status).toBe(200);
    expect((await api("POST", to + `/tasks/${task}?messages=0`)).status).toBe(200);
    const hidden = await api("GET", to + "/project/files?q=source-only");
    const upload = await fetch(fixture.info.url + to + "/project/files?path=destination-upload.txt", { method: "PUT", headers: { ...headers, "content-type": "application/octet-stream" }, body: "destination upload bytes" });
    expect.soft({ files: hidden.body.files, upload: upload.status, sourceWritten: existsSync(join(sourceFolder, "destination-upload.txt")), destinationWritten: existsSync(join(targetFolder, "destination-upload.txt")) })
      .toEqual({ files: [], upload: destinationKind === "own-folder" ? 200 : 409, sourceWritten: false, destinationWritten: destinationKind === "own-folder" });
    if (destinationKind === "own-folder") {
      expect((await api("GET", to + "/project/files?q=destination-only")).body.files).toEqual(["destination-only.md"]);
    }
    const originalMove = await api("POST", to + `/tasks/${original}/move`, { toGroupId: source.id });
    expect.soft([originalMove.status, originalMove.body.error]).toEqual([409, "Main stays in its project: it cannot be moved"]);
    const sourceMain = await api("POST", from + `/tasks/${source.threadId}/move`, { toGroupId: target.id });
    expect(sourceMain.body.error).toBe("Main stays in its project: it cannot be moved");
  }, 60000);

  it("W-P09-MOVE: a thread moves to another project with its messages and a fresh engine, across a restart; Main, a working thread and a thread whose bot is not there stay", async () => {
    const instances = (await api("GET", "/api/instances")).body.instances;
    const modelOf = (id: string) => instances.find((i: any) => i.instanceId === id).models.options[0].id;
    const bot = async (name: string, instanceId: string) => {
      const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: modelOf(instanceId) } }); expect(made.status).toBe(201);
      await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false });
      return made.body.bot.id as string;
    };
    const karl = await bot("Karl", "verification"), millie = await bot("Millie", "verification"), stuck = await bot("Stuck", "hold");
    const project = async (clientId: string, members: string[]) => {
      const made = await api("POST", "/api/projects", { clientId, purpose: clientId, mode: "chat", members, leadBotId: members[0] }); expect(made.status).toBe(200);
      label[made.body.group.id] = clientId; return made.body.group.id as string;
    };
    const novel = await project("Novel", [karl, millie]), stories = await project("Stories", [karl]), busy = await project("Busy", [stuck, karl]);
    const thread = async (groupId: string, title: string, botId?: string) => (await api("POST", `/api/groups/${groupId}/tasks`, { title, ...(botId ? { botId } : {}) })).body.task.threadId as string;
    const chapter = await thread(novel, "Chapter three", karl), four = await thread(novel, "Chapter four", karl), notes = await thread(novel, "Notes", karl), blurb = await thread(novel, "Blurb", millie);
    const mainOfNovel = (await groups()).find((g) => g.id === novel).tasks.find((t: any) => t.threadId === `project-${novel}`)?.threadId
      ?? (await groups()).find((g) => g.id === novel).tasks.at(-1).threadId;
    // control: a thread that stays resumes its engine session from one turn to the next
    await send(novel, notes, "first note"); const noteOne = await turnOf("first note");
    await send(novel, notes, "second note"); const noteTwo = await turnOf("second note");
    // the thread has a kept engine and a message before it moves
    await send(novel, chapter, "draft chapter three before the move");
    const before = await turnOf("draft chapter three before the move"); await idle(novel);
    const moveTo = (from: string, threadId: string, toGroupId: string) => api("POST", `/api/groups/${from}/tasks/${threadId}/move`, { toGroupId });
    const moved = await moveTo(novel, chapter, stories);
    const seen: Record<string, unknown> = {
      "move": [moved.status, moved.body?.error ?? "", moved.body?.task?.threadId === chapter ? "same thread id" : "other id", moved.body?.task?.botId === karl ? "Karl" : "no bot"],
      "listed in": await where("Chapter three", "Blurb"),
      "engine, thread that stays": noteOne.session !== undefined && noteTwo.session === noteOne.session ? "resumes its session" : "fresh session",
      "launch, thread that stays": noteTwo.pid === noteOne.pid ? "same process" : noteTwo.resumed ? "new process with --resume" : "new process, fresh",
    };
    const opened = await api("POST", `/api/groups/${stories}/tasks/${chapter}?messages=20`);
    seen["history in Stories"] = [opened.status, JSON.stringify(opened.body).includes("draft chapter three before the move")];
    // the next turn on the moved thread (only reachable when the thread is in Stories)
    if (opened.status === 200) {
      await send(stories, chapter, "continue chapter three after the move");
      const after = await turnOf("continue chapter three after the move");
      seen["engine after the move"] = after.session === undefined || after.session === before.session || after.pid === before.pid ? "resumes its session" : "fresh session";
      expect(after.resumed).toBe(false);
      await idle(stories);
    } else seen["engine after the move"] = "no turn: the thread is not in Stories";
    // a move is on disk when it answers: the server restarts straight after it, with no other write in between
    seen["move then restart"] = (await moveTo(novel, four, stories)).status;
    await fixture.restart(); await signIn();
    seen["after restart"] = await where("Chapter three", "Chapter four", "Blurb");
    const main = await moveTo(novel, mainOfNovel, stories), notThere = await moveTo(novel, blurb, stories);
    const busyThread = await thread(busy, "Long job");
    await send(busy, busyThread, "start the long job");
    await turnOf("start the long job");
    const working = await moveTo(busy, busyThread, stories);
    // an idle project whose thread is owed the answer of an ask still live (waiting on another bot): the answer would come back here
    const asking = await project("Asking", [karl]), owed = await thread(asking, "Owed an answer", karl);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      db.prepare(`INSERT INTO room_requests (id, root_id, group_id, target_thread_id, verb, from_kind, from_bot_id, to_bot_id, origin, root_thread_id, audience_fingerprint,
        not_owner_audience, unattended, return_thread_id, return_bot_id, admission_key, state, created_at) VALUES ('w-ask', 'w-ask', ?, ?, 'ask', 'bot', ?, ?, 'server', ?, 'fixture', 0, 0, ?, ?, 'w-ask', 'waiting_bot', ?)`)
        .run(asking, `project-${asking}`, karl, karl, `project-${asking}`, owed, karl, Date.now());
    } finally { db.close(); }
    const owedMove = await moveTo(asking, owed, stories);
    seen["refused"] = { main: main.status, "bot not there": notThere.status, working: working.status, "owed an answer": owedMove.status };
    seen["after refusals"] = { ...(await where("Chapter three", "Blurb", "Long job", "Owed an answer")), "Main of Novel": (await groups()).find((g) => g.id === novel).tasks.some((t: any) => t.threadId === mainOfNovel) };
    expect(seen).toEqual({
      "move": [200, "", "same thread id", "Karl"],
      "listed in": { "Chapter three": ["Stories"], "Blurb": ["Novel"] },
      "history in Stories": [200, true],
      "engine, thread that stays": "resumes its session",
      "launch, thread that stays": expected.launch,
      "engine after the move": "fresh session",
      "move then restart": 200,
      "after restart": { "Chapter three": ["Stories"], "Chapter four": ["Stories"], "Blurb": ["Novel"] },
      "refused": { main: 409, "bot not there": 409, working: 409, "owed an answer": 409 },
      "after refusals": { "Chapter three": ["Stories"], "Blurb": ["Novel"], "Long job": ["Busy"], "Owed an answer": ["Asking"], "Main of Novel": true },
    });
  }, 180_000);
});

describe("P04/P09 project folder at dispatch", () => {
  const folders: string[] = [];
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, turnLog: { replies: [] }, instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const {registerHooks}=await import('node:module');
      const gate=path.join(process.env.MURAGE_DATA_DIR,'folder-turn-setup');
      globalThis.__fixtureProjectFolderSetup = threadId => {
        if (!fs.existsSync(gate) || fs.readFileSync(gate, 'utf8') !== threadId) return;
        fs.writeFileSync(gate + '.waiting', '');
        return new Promise(resolve => {
          const timer = setInterval(() => { if (!fs.existsSync(gate)) { clearInterval(timer); resolve(); } }, 10);
        });
      };
      const entry=${JSON.stringify(pathToFileURL(join(SERVER_DIR, "index.ts")).href)};
      registerHooks({load(url, context, next) {
        const loaded=next(url,context);
        if(url!==entry)return loaded;
        const anchor='let roomPinnedCwd: string | null = null;';
        const source=String(loaded.source);
        if(!source.includes(anchor))throw new Error('Project folder setup fixture anchor missing');
        return {...loaded, source:source.replace(anchor,
          'const folderSetupGate=globalThis.__fixtureProjectFolderSetup(threadId);if(folderSetupGate)await folderSetupGate;'+anchor)};
      }});
    ` });
    await signIn();
  }, 30000);
  afterAll(async () => {
    await fixture?.close();
    for (const dir of folders) rmSync(dir, { recursive: true, force: true });
  });

  it.each(["fresh", "queued", "during setup"])("FOLDER-TURN %s uses the selected folder and keeps the separate work root", async (timing) => {
    const original = realpathSync(mkdtempSync(join(tmpdir(), "project-original-")));
    const picked = realpathSync(mkdtempSync(join(tmpdir(), "project-picked-")));
    // A retained Windows engine can still hold either folder as its working directory.
    folders.push(original, picked);
    const model = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
    const created = await api("POST", "/api/bots", { name: "Folder fixture " + timing, modelSelection: { instanceId: "verification", model } });
    expect(created.status).toBe(201);
    const bot = created.body.bot.id;
    expect((await api("PATCH", `/api/bots/${bot}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const project = await api("POST", "/api/projects", { clientId: timing.replace(" ", "-"), purpose: timing, mode: "chat", members: [bot], leadBotId: bot, folder: original });
    expect(project.status).toBe(200);
    const route = `/api/groups/${project.body.group.id}`;
    const made = await api("POST", route + "/tasks", { title: "Test folder", botId: bot });
    expect(made.status).toBe(201);
    const { threadId } = made.body.task as { threadId: string };
    const roots = (await api("GET", route + "/project")).body.settings.workRoots;
    const chooseFolder = async () => {
      expect((await api("PATCH", route, { cwd: picked })).status).toBe(200);
      expect((await api("GET", route + "/project")).body.settings.workRoots).toEqual(roots);
    };
    const readTurn = (text: string) => {
      if (!existsSync(fixture.fixtureDumpLogPath)) return undefined;
      return readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").filter(Boolean)
        .map(row => JSON.parse(row) as { prompt: unknown; cwd: string; pid: number })
        .find(row => JSON.stringify(row.prompt).includes(text));
    };
    const gate = join(fixture.info.dataDir, "folder-turn-setup");
    const file = timing.replace(" ", "-") + "-folder-witness.md";
    const text = `__fixture_write_output__:${file}`;
    let heldPid: number | undefined;
    try {
      if (timing === "fresh") await chooseFolder();
      if (timing === "during setup") writeFileSync(gate, threadId);
      if (timing === "queued") {
        expect((await api("PATCH", "/api/config", { features: { roomsThreadAdmission: false } })).status).toBe(200);
        const hold = "__fixture_hold_authority__ wait while project folder changes";
        const room = await api("POST", "/api/groups", { name: "Busy fixture", memberIds: [bot], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot } } });
        expect((await api("POST", `/api/groups/${room.body.group.id}/messages`, { text: hold })).status).toBe(202);
        await expect.poll(() => (heldPid = readTurn(hold)?.pid), { timeout: 15000 }).toBeDefined();
      }
      expect((await api("POST", route + "/messages", { threadId, text })).status).toBe(202);
      if (timing === "during setup") {
        await expect.poll(() => existsSync(gate + ".waiting"), { timeout: 15000 }).toBe(true);
        await chooseFolder();
        unlinkSync(gate);
      }
      if (heldPid) {
        await expect.poll(() => {
          const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
          try { return db.prepare("SELECT state FROM room_requests WHERE target_thread_id=? AND verb='room_turn'").get(threadId)?.state; }
          finally { db.close(); }
        }, { timeout: 15000 }).toBe("queued");
        await chooseFolder();
        writeFileSync(join(fixture.fixtureFinishGateDir, String(heldPid)), "done");
        heldPid = undefined;
      }
      await expect.poll(() => {
        const turn = readTurn(text);
        return Boolean(turn && existsSync(join(turn.cwd, file)));
      }, { timeout: 15000 }).toBe(true);
      expect({ cwd: readTurn(text)?.cwd, old: existsSync(join(original, file)), picked: existsSync(join(picked, file)) })
        .toEqual({ cwd: picked, old: false, picked: true });
    } finally {
      if (existsSync(gate)) unlinkSync(gate);
      if (heldPid) writeFileSync(join(fixture.fixtureFinishGateDir, String(heldPid)), "done");
      if (timing === "queued") await api("PATCH", "/api/config", { features: { roomsThreadAdmission: true } });
    }
  }, 60000);
});
