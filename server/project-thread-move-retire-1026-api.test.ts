// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// 1.0.26 P09 Move (design r4 6.7 b): "its kept engine is retired". With warm engines kept (features.warmS2r), the moved thread's idle engine
// process is ended by the move itself; a thread of another bot that stays keeps its engine.
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
let fixture: VerificationServer, headers: Record<string, string>;
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
}
beforeAll(async () => {
  // the pool never evicts on memory here (no free-memory floor, a fixed budget), so both engines stay until something ends them
  fixture = await launchVerificationServer({ ...process.env, MURAGE_WARM_POOL_MIN_FREE_MB: "0", MURAGE_WARM_POOL_BUDGET_MB: "65536" }, undefined, { dumpLog: true, turnLog: { replies: ["Noted.", "Noted.", "Noted."] }, instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.features={...(cfg.features??{}),warmS2r:true};fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
}, 30000);
afterAll(async () => { await fixture?.close(); });

const groups = async () => (await api("GET", "/api/bots?messages=0")).body.groups as any[];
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
// the engine process of the turn whose prompt holds this word
async function pidOf(word: string) {
  for (let i = 0; i < 200; i++) {
    const line = (() => { try { return readFileSync(fixture.fixtureDumpLogPath, "utf8"); } catch { return ""; } })().split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((d) => JSON.stringify(d.prompt).includes(word));
    if (line) return line.pid as number;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no turn for ${word}`);
}
const alive = (pid: number) => { try { process.kill(pid, 0); return "running"; } catch { return "ended"; } };

it("W-P09-MOVE-RETIRE: a move ends the moved thread's kept engine process; another bot's thread that stays keeps its engine", async () => {
  const instances = (await api("GET", "/api/instances")).body.instances;
  const model = instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
  const bot = async (name: string) => {
    const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } }); expect(made.status).toBe(201);
    await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false });
    return made.body.bot.id as string;
  };
  const karl = await bot("Karl"), millie = await bot("Millie");
  const project = async (clientId: string, members: string[]) => {
    const made = await api("POST", "/api/projects", { clientId, purpose: clientId, mode: "chat", members, leadBotId: members[0] }); expect(made.status).toBe(200);
    return made.body.group.id as string;
  };
  const novel = await project("Novel", [karl, millie]), stories = await project("Stories", [karl]);
  const thread = async (title: string, botId: string) => (await api("POST", `/api/groups/${novel}/tasks`, { title, botId })).body.task.threadId as string;
  const blurb = await thread("Blurb", millie), chapter = await thread("Chapter three", karl);
  await send(novel, blurb, "@Millie draft the blurb"); const blurbPid = await pidOf("draft the blurb");
  await send(novel, chapter, "draft chapter three before the move"); const chapterPid = await pidOf("draft chapter three before the move");
  await idle(novel);
  const before = { "Chapter three": alive(chapterPid), "Blurb": alive(blurbPid) };
  const moved = await api("POST", `/api/groups/${novel}/tasks/${chapter}/move`, { toGroupId: stories });
  const after = { "Chapter three": alive(chapterPid), "Blurb": alive(blurbPid) };
  expect({ moved: moved.status, before, after }).toEqual({
    moved: 200,
    // precondition: both threads keep an idle engine once their turn is over
    before: { "Chapter three": "running", "Blurb": "running" },
    // the move answers only once the moved thread's engine has ended; the thread that stays is untouched
    after: { "Chapter three": "ended", "Blurb": "running" },
  });
}, 90000);
