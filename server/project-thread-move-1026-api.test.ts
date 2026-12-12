// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P09 Move (design r4 6.7 b): a thread goes to another project in one groups.json write with the same thread id, so its messages
// come with it; its kept engine is retired; Main, a working thread and a thread whose bot is not in the other project stay where they are.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
let fixture: VerificationServer, headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
const signIn = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret }; };
beforeAll(async () => {
  // a second engine whose turns hang, so one project really is working when a move is asked
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, turnLog: { replies: ["Noted.", "Noted.", "Noted.", "Noted."] }, instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  await signIn();
}, 30000);
afterAll(async () => { await fixture?.close(); });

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
// the engine process and whether it resumed an earlier session, for the turn whose prompt holds this word
async function turnOf(word: string) {
  for (let i = 0; i < 200; i++) {
    const line = (() => { try { return readFileSync(fixture.fixtureDumpLogPath, "utf8"); } catch { return ""; } })().split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((d) => JSON.stringify(d.prompt).includes(word));
    if (line) return { pid: line.pid as number, resumed: (line.argv as string[]).includes("--resume") };
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no turn for ${word}`);
}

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
  await send(novel, notes, "first note"); await turnOf("first note");
  await send(novel, notes, "second note"); const noteTwo = await turnOf("second note");
  // the thread has a kept engine and a message before it moves
  await send(novel, chapter, "draft chapter three before the move");
  await turnOf("draft chapter three before the move"); await idle(novel);
  const moveTo = (from: string, threadId: string, toGroupId: string) => api("POST", `/api/groups/${from}/tasks/${threadId}/move`, { toGroupId });
  const moved = await moveTo(novel, chapter, stories);
  const seen: Record<string, unknown> = {
    "move": [moved.status, moved.body?.error ?? "", moved.body?.task?.threadId === chapter ? "same thread id" : "other id", moved.body?.task?.botId === karl ? "Karl" : "no bot"],
    "listed in": await where("Chapter three", "Blurb"),
    "engine, thread that stays": noteTwo.resumed ? "resumes its session" : "fresh session",
  };
  const opened = await api("POST", `/api/groups/${stories}/tasks/${chapter}?messages=20`);
  seen["history in Stories"] = [opened.status, JSON.stringify(opened.body).includes("draft chapter three before the move")];
  // the next turn on the moved thread (only reachable when the thread is in Stories)
  if (opened.status === 200) {
    await send(stories, chapter, "continue chapter three after the move");
    const after = await turnOf("continue chapter three after the move");
    seen["engine after the move"] = after.resumed ? "resumes its session" : "fresh session";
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
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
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
    "engine after the move": "fresh session",
    "move then restart": 200,
    "after restart": { "Chapter three": ["Stories"], "Chapter four": ["Stories"], "Blurb": ["Novel"] },
    "refused": { main: 409, "bot not there": 409, working: 409, "owed an answer": 409 },
    "after refusals": { "Chapter three": ["Stories"], "Blurb": ["Novel"], "Long job": ["Busy"], "Owed an answer": ["Asking"], "Main of Novel": true },
  });
}, 180_000);
