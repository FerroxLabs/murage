// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-roomfolder: which folder a room turn's engine works in (server/index.ts runGroupMemberTurnDispatch). A new room works in its own folder.
// In a room from before rooms had folders of their own, and in a room whose chosen folder opens the bot's notes, only the owner's turns
// work in that wider folder. Real server and room route; only the engine is a fixture, and it records the folder it was started in
// and what it finds there.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProxyHandler } from "../companion/src/proxy.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { turnSecret } from "./turn-credential.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const HOLD = "HOLDFOLDERTURN", CALL = "CALLTHEOTHER";
const NOTES_WORD = "BLUEGATE", FILE_WORD = "GREENGATE";
type Seen = { pid: number; cwd: string; cwdEntries: string[]; argv: string[]; prompt: unknown; systemPrompt: string | null; mcpConfig?: { mcpServers?: Record<string, unknown> } | null };
type Room = { id: string; threadId: string };

describe.skipIf(process.platform === "win32")("the folder a room turn works in", () => {
  let fixture: VerificationServer, base: string, headers: Record<string, string>, model: string, count = 0;
  const api = async (method: string, path: string, body?: unknown, owner: boolean | Record<string, string> = true) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(owner === true ? headers : owner || {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    expect(response.status, `${method} ${path} ${text.slice(0, 400)}`).toBeLessThan(300);
    return JSON.parse(text) as any;
  };
  const desktop = async () => {
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  };
  const history = () => join(fixture.info.dataDir, "turns.jsonl");
  const seen = (): Seen[] => existsSync(history()) ? readFileSync(history(), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const groupsFile = () => join(fixture.info.dataDir, "groups.json");
  const idle = (id: string) => expect.poll(async () => {
    const state = (await api("GET", "/api/bots?messages=0")).groups.find((group: any) => group.id === id);
    return Boolean(state.working || state.busyBotId);
  }, { timeout: 30_000 }).toBe(false);
  /** The one engine turn `send` starts in the room. */
  const turn = async (room: Room, send: () => Promise<unknown>): Promise<Seen> => {
    const before = seen().length;
    await send();
    await expect.poll(() => seen().length, { timeout: 30_000, message: "the engine never started" }).toBeGreaterThan(before);
    await idle(room.id);
    return seen()[before]!;
  };
  const say = (room: Room, owner: boolean) => turn(room, () => api("POST", `/api/groups/${room.id}/messages`, { text: `Hello number ${++count}` }, owner));
  const newBot = async (name = `Alpha ${++count}`) => {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "fixtureClaude", model } })).bot as { id: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const folder = join(realpathSync(fixture.info.dataDir), "workspaces", bot.id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "MEMORY.md"), `# Memory\n\n- The gate word is ${NOTES_WORD}.\n`);
    writeFileSync(join(folder, "plan.txt"), `The gate word is ${FILE_WORD}.\n`);
    return { id: bot.id, folder };
  };
  const newRoom = async (botId: string, extra: Record<string, unknown> = {}): Promise<Room> =>
    (await api("POST", "/api/groups", { name: `Room ${++count}`, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } }, ...extra })).group;
  /** Saves the room as one from before rooms had folders of their own: it has worked, with no folder chosen and no mark of any bot's. */
  const olden = async (room: Room, more: Record<string, unknown> = {}) => {
    await fixture.stop();
    const groups = JSON.parse(readFileSync(groupsFile(), "utf8")) as any[], saved = groups.find(group => group.id === room.id);
    for (const holder of [saved, saved.tasks.find((item: any) => item.threadId === room.threadId)]) { holder.pinnedCwd = null; delete holder.procedurePins; delete holder.ownRoomFolders; }
    Object.assign(saved, more);
    writeFileSync(groupsFile(), JSON.stringify(groups));
    await fixture.restart(); await desktop();
  };
  /** Saves the bot's newest reply in the room as an open card, as 1.0.25 wrote one: it let every turn ask for a key or a connected app.
   * `named`: the card names the request of the turn that raised it, as this version writes it; 1.0.25 and 1.0.26 did not. */
  const raiseCard = async (room: Room, kind: "secret" | "connector", named = false) => {
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      const row = db.prepare("SELECT id,json FROM messages WHERE thread_id=? AND role='bot' AND kind='text' ORDER BY rowid DESC LIMIT 1").get(room.threadId) as { id: string; json: string };
      // 1.0.25 kept no sender on a row
      const { text: _text, senderSubject: _sender, requestId, ...saved } = JSON.parse(row.json), requestKey = `card-${++count}`;
      const card = kind === "secret" ? { secret: { target: "openaiApiKey", label: "Fixture key", description: "Fixture", placeholder: "", helpUrl: "", requestKey } }
        : { connector: { slug: "gmail", label: "Gmail", description: "Fixture", status: "connected", resumeKey: requestKey } };
      expect(db.prepare("UPDATE messages SET kind=?,text=NULL,json=? WHERE id=?").run(kind, JSON.stringify({ ...saved, kind, ...card, ...(named ? { requestId } : {}) }), row.id).changes).toBe(1);
      return row.id;
    } finally { db.close(); await fixture.restart(); await desktop(); }
  };
  const answerCard = (room: Room, botId: string, card: string, kind: "secret" | "connector") =>
    turn(room, () => api("POST", `/api/bots/${botId}/${kind === "secret" ? "secret-cards" : "connector-cards"}/${card}/${kind === "secret" ? "dismiss" : "resume"}`, { threadId: room.threadId }));
  const newPair = async (second?: string) => {
    const bots = [await newBot(), await newBot(second)] as const;
    const room = (await api("POST", "/api/groups", { name: `Room ${++count}`, memberIds: bots.map(bot => bot.id), setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[0].id } } })).group as Room;
    return { first: bots[0], second: bots[1], room };
  };
  /** The turns `send` starts in the room, as many as asked for. */
  const turns = async (room: Room, many: number, send: () => Promise<unknown>) => {
    const before = seen().length;
    await send();
    await expect.poll(() => seen().length, { timeout: 30_000, message: "a bot never started" }).toBe(before + many);
    await idle(room.id);
    return seen().slice(before);
  };
  const firstRequest = (room: Room, botId: string): string => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
    try { return (db.prepare("SELECT id FROM room_requests WHERE verb='room_turn' AND group_id=? AND to_bot_id=? ORDER BY rowid LIMIT 1").get(room.id, botId) as { id: string }).id; } finally { db.close(); }
  };
  /** The saved words this turn could reach: files opened by name from its folder or a folder it was given, and the text it was sent. */
  const reaches = (at: Seen) => {
    const folders = [at.cwd, ...at.argv.flatMap((arg, i) => arg === "--add-dir" && at.argv[i + 1] ? [at.argv[i + 1]!] : [])];
    const text = [...folders.flatMap(folder => ["MEMORY.md", "plan.txt"].map(name => join(folder, name)).filter(existsSync).map(file => readFileSync(file, "utf8"))), JSON.stringify(at.prompt), at.systemPrompt ?? ""].join("\n");
    return { notes: text.includes(NOTES_WORD), file: text.includes(FILE_WORD) };
  };

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "room-folder-")));
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.fixtureClaude={driver:'claudeAgent',displayName:'Recording fixture',config:{cli:${JSON.stringify(FAKE_CLAUDE)}},
        environment:{FAKE_CLAUDE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'turn.json'),FAKE_CLAUDE_DUMP_EACH_TURN:'1',FAKE_CLAUDE_DUMP_HISTORY:path.join(process.env.MURAGE_DATA_DIR,'turns.jsonl'),
          FAKE_CLAUDE_HOLD_MARKER:${JSON.stringify(HOLD)},FAKE_CLAUDE_HOLD_GATE:${JSON.stringify(join(base, "gate"))},FAKE_CLAUDE_MENTION_MARKER:${JSON.stringify(CALL)},FAKE_CLAUDE_MENTION_REPLY:'@Echo please look at this'}};
      fs.writeFileSync(file,JSON.stringify(cfg));
      // roomCheck: the check whether another person ever wrote in a room: its longest go, the whole of it, and how often the app had its turn meanwhile
      globalThis.__roomCheck=async(check)=>{const began=performance.now();let last=began,longest=0,turns=0,over=false;
        const beat=()=>{const now=performance.now();longest=Math.max(longest,now-last);last=now;if(!over){turns++;setImmediate(beat);}};
        try{const said=check();beat();return await said;}finally{over=true;beat();fs.appendFileSync(at('room-check.txt'),JSON.stringify({longest,whole:last-began,turns})+'\\n');}};
      // count-rows: how many rows of that thread's transcript the server has been handed since the file was written
      {const {StatementSync}=await import('node:sqlite');const D=process.env.MURAGE_DATA_DIR;let thread,read=0,told=-1;
        setInterval(()=>{if(!thread&&fs.existsSync(path.join(D,'count-rows'))){thread=fs.readFileSync(path.join(D,'count-rows'),'utf8');read=0;}
          if(thread&&told!==read){told=read;fs.writeFileSync(path.join(D,'rows-read'),String(read));}},20).unref();
        const all=StatementSync.prototype.all;
        StatementSync.prototype.all=function(...args){const out=all.apply(this,args);if(thread&&args[0]===thread&&/json FROM messages/.test(this.sourceSQL))read+=out.length;return out;};}
      // refuse-second: the next-but-one room start is refused over its memory once, before anything reaches the engine, as a Forget meanwhile does
      const {registerHooks}=await import('node:module');
      const at=name=>path.join(process.env.MURAGE_DATA_DIR,name);
      globalThis.__refuseStart=()=>{if(!fs.existsSync(at('refuse-second')))return;
        const left=Number(fs.readFileSync(at('refuse-second'),'utf8'))-1;
        if(left>0)return fs.writeFileSync(at('refuse-second'),String(left));
        fs.rmSync(at('refuse-second'));fs.writeFileSync(at('refused'),'1');throw new Error('MEMORY_CONTEXT_REVOKED');};
      registerHooks({load(url,context,next){
        const out=next(url,context);
        if(!url.endsWith('/server/index.ts'))return out;
        const anchor='submissionBoundary.beforeSubmit(validateRoomSubmission)',source=String(out.source);
        if(source.split(anchor).length!==2)throw new Error('missing room submission anchor');
        const check=/(await )?roomHasOtherPerson\\(threadId\\)/;
        if(!check.test(source))throw new Error('missing room check');
        return {...out,shortCircuit:true,source:source.replace(check,'await __roomCheck(() => roomHasOtherPerson(threadId))').replace(anchor,'submissionBoundary.beforeSubmit(() => { globalThis.__refuseStart?.(); validateRoomSubmission(); })')};
      }});
    ` });
    await desktop();
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "fixtureClaude").models.options[0].id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

  it("a new room: owner, another person, owner", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), own = join(bot.folder, "threads", room.threadId);
    const first = await say(room, true);
    expect(first.cwd).toBe(own);
    const other = await say(room, false);
    expect(other.cwd).toBe(own);
    expect(reaches(other)).toEqual({ notes: false, file: false });
    // the owner's next turn finds the files of the first one, and is still told the bot's notes
    const last = await say(room, true);
    expect(last.cwd).toBe(own);
    expect(reaches(last)).toEqual({ notes: true, file: false });
    expect((await say(room, false)).cwd).toBe(own);
  }, 180_000);

  it("a room from 1.0.25: owner, another person, owner, and the owner's process is not kept for the other person", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), own = join(bot.folder, "threads", room.threadId);
    await say(room, true);
    await fixture.stop();
    // as 1.0.25 saved it: no chosen folder, and the room marked as one that works in the bot's folder
    const groups = JSON.parse(readFileSync(groupsFile(), "utf8")) as any[];
    const saved = groups.find(group => group.id === room.id), task = saved.tasks.find((item: any) => item.threadId === room.threadId);
    expect(task.pinnedCwd).toBeNull();
    task.procedurePins[bot.id].legacyRoomWorkspace = true;
    writeFileSync(groupsFile(), JSON.stringify(groups));
    await fixture.restart(); await desktop();
    const first = await say(room, true), warm = await say(room, true);
    expect([first.cwd, warm.cwd]).toEqual([bot.folder, bot.folder]);
    expect(warm.pid, "the owner's second turn did not reuse the running engine").toBe(first.pid);
    const other = await say(room, false);
    expect(other.cwd).toBe(own);
    expect(other.pid).not.toBe(warm.pid);
    expect(reaches(other)).toEqual({ notes: false, file: false });
    const last = await say(room, true);
    expect(last.cwd).toBe(bot.folder);
    expect(last.pid).not.toBe(other.pid);
    expect(reaches(last)).toEqual({ notes: true, file: true });
  }, 240_000);

  it("a marked room after a restart: another person's turns stay in the room's own folder, a continued session too", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), own = join(bot.folder, "threads", room.threadId);
    await olden(room);
    for (const owner of [true, false, true]) await say(room, owner);
    await fixture.restart(); await desktop();
    // a restart starts every room on a fresh session; the person's next turn continues that session
    const after = await say(room, false), resumed = await say(room, false);
    expect(resumed.pid === after.pid || resumed.argv.includes("--resume"), "the second turn did not continue the session").toBe(true);
    expect([after.cwd, resumed.cwd]).toEqual([own, own]);
    expect((await say(room, true)).cwd).toBe(bot.folder);
  }, 240_000);

  it("a phone message without the owner's proof is another person's", async () => {
    const bot = await newBot(), room = await newRoom(bot.id);
    await olden(room);
    await say(room, true);
    const phone = await turn(room, () => api("POST", `/api/groups/${room.id}/messages`, { text: "Hello from a phone" }, { "x-murage-companion": "1" }));
    expect(phone.cwd).toBe(join(bot.folder, "threads", room.threadId));
    expect(reaches(phone)).toEqual({ notes: false, file: false });
  }, 180_000);

  it("the owner's Retry of another person's line runs as that person's", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), own = join(bot.folder, "threads", room.threadId), gate = join(base, "gate"), words = "Words to run again";
    await olden(room);
    rmSync(gate, { force: true });
    const before = seen().length;
    await api("POST", `/api/groups/${room.id}/messages`, { text: `${HOLD} hello` });
    await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(before + 1);
    const queued = await api("POST", `/api/groups/${room.id}/messages`, { text: words }, false);
    expect(queued.queued).toBe(true);
    writeFileSync(gate, "");
    // the engine fixture records a held prompt twice, when it arrives and when it goes on (fake-claude-cli.ts playTurn): both rows are the one
    // owner's turn of one process, and the other person's words start exactly one turn after it
    await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(before + 3);
    await idle(room.id);
    const ran = seen().slice(before), theirs = () => ran[2];
    expect(ran.map(at => JSON.stringify(at.prompt).includes(words))).toEqual([false, false, true]);
    expect(ran[1]!.pid).toBe(ran[0]!.pid);
    // the owner's own turn in between, so the newest turn of the room is the owner's when Retry is pressed
    const owners = await say(room, true);
    const again = await turn(room, () => api("POST", `/api/groups/${room.id}/requests/${queued.queueId}/retry`, {}));
    expect(JSON.stringify(again.prompt)).toContain(words);
    expect([theirs()!.cwd, again.cwd]).toEqual([own, own]);
    expect(reaches(again)).toEqual({ notes: false, file: false });
    expect(owners.cwd).toBe(bot.folder);
  }, 180_000);

  it.each([["by name", "Hello @Delta"], ["by everyone", "@everyone hello"], ["by the first bot's reply", `${CALL} hello`]])("two bots and no owner turn: the second bot, called %s, works in the room's own folder", async (_way, text) => {
    const { first, second, room } = await newPair(text.startsWith(CALL) ? "Echo" : text.includes("@Delta") ? "Delta" : undefined);
    // in a room from before the turn engine a bot's reply may call another bot
    await olden(room, text.startsWith(CALL) ? { mentionChain: true } : {});
    const before = seen().length;
    if (text.includes("@Delta")) await say(room, false);
    await api("POST", `/api/groups/${room.id}/messages`, { text }, false);
    await expect.poll(() => seen().length, { timeout: 30_000, message: "the second bot never started" }).toBe(before + 2);
    await idle(room.id);
    const [one, two] = seen().slice(before);
    expect([one!.cwd, two!.cwd]).toEqual([first, second].map(bot => join(bot.folder, "threads", room.threadId)));
    expect(reaches(two!)).toEqual({ notes: false, file: false });
  }, 180_000);

  it("the owner's Retry of another person's line: the bot its reply calls is not the owner's turn either", async () => {
    const { first, second, room } = await newPair("Echo");
    await olden(room, { mentionChain: true });
    const start = seen().length;
    await api("POST", `/api/groups/${room.id}/messages`, { text: `${CALL} hello` }, false);
    await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(start + 2);
    await idle(room.id);
    const request = firstRequest(room, first.id);
    // the owner's newer line, then the owner presses Retry on the older one
    await say(room, true);
    const before = seen().length;
    await api("POST", `/api/groups/${room.id}/requests/${request}/retry`, {});
    await expect.poll(() => seen().length, { timeout: 30_000, message: "the called bot never started" }).toBe(before + 2);
    await idle(room.id);
    const [one, two] = seen().slice(before);
    expect([one!.cwd, two!.cwd]).toEqual([first, second].map(bot => join(bot.folder, "threads", room.threadId)));
    expect(reaches(two!)).toEqual({ notes: false, file: false });
    const tools = (at: Seen) => Object.keys(at.mcpConfig?.mcpServers ?? {});
    expect(tools(two!)).not.toContain("agents");
  }, 240_000);

  it("a project without a folder: the owner's own routine keeps the bot's folder, another person's turn has the room's own", async () => {
    const bot = await newBot();
    const made = await api("POST", "/api/projects", { clientId: "room-folder-routine", purpose: "Notes", mode: "bots", members: [bot.id], leadBotId: bot.id });
    const room = (await api("GET", "/api/bots?messages=0")).groups.find((group: any) => group.id === made.group.id) as Room;
    await olden(room);
    await say(room, true);
    const other = await say(room, false);
    const routine = (await api("POST", "/api/routines", { botId: bot.id, name: "Notes", prompt: "Hello", target: "room-goal", groupId: room.id, threadId: room.threadId, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } })).routine;
    const run = await turn(room, () => api("POST", `/api/routines/${routine.id}/run`));
    expect(run.cwd).toBe(bot.folder);
    expect(other.cwd).not.toBe(bot.folder);
    expect(reaches(other)).toEqual({ notes: false, file: false });
  }, 180_000);

  it("a room with its own chosen folder stays there for everybody", async () => {
    const bot = await newBot(), chosen = join(base, "chosen"); mkdirSync(chosen);
    const room = await newRoom(bot.id);
    await api("PATCH", `/api/groups/${room.id}`, { cwd: chosen });
    const folders: string[] = [];
    for (const owner of [true, false, true]) folders.push((await say(room, owner)).cwd);
    expect(folders).toEqual([chosen, chosen, chosen]);
  }, 180_000);

  it("a project's room stays in the project folder for everybody", async () => {
    const bot = await newBot(), folder = join(base, "project"); mkdirSync(folder);
    const made = await api("POST", "/api/projects", { clientId: "room-folder-project", purpose: "Notes", mode: "bots", members: [bot.id], leadBotId: bot.id, folder });
    const room = (await api("GET", "/api/bots?messages=0")).groups.find((group: any) => group.id === made.group.id) as Room;
    const folders: string[] = [];
    for (const owner of [true, false, true]) folders.push((await say(room, owner)).cwd);
    expect(folders).toEqual([folder, folder, folder]);
  }, 180_000);

  it("a room begun in 1.0.25 and never marked keeps its own folder for the owner after another person's turn", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), own = join(bot.folder, "threads", room.threadId);
    await say(room, true);
    await fixture.stop();
    const groups = JSON.parse(readFileSync(groupsFile(), "utf8")) as any[], task = groups.find(group => group.id === room.id).tasks[0];
    delete task.ownRoomFolders;
    expect([task.pinnedCwd, task.procedurePins[bot.id].legacyRoomWorkspace]).toEqual([null, undefined]);
    writeFileSync(groupsFile(), JSON.stringify(groups));
    await fixture.restart(); await desktop();
    expect([(await say(room, false)).cwd, (await say(room, true)).cwd]).toEqual([own, own]);
  }, 180_000);

  it("a new room with two bots: the owner's turn of the second bot is in the room's own folder too", async () => {
    const { first, second, room } = await newPair();
    const own = [first, second].map(bot => join(bot.folder, "threads", room.threadId));
    const spoke = await turns(room, 2, () => api("POST", `/api/groups/${room.id}/messages`, { text: "@everyone hello" }));
    expect(spoke.map(at => at.cwd).sort()).toEqual(own.sort());
  }, 180_000);

  it.each([["new", false, false], ["older", true, false], ["never marked", false, true]])("a skill switched off does not move the folder of the owner's turns in a %s room", async (_name, old, unmarked) => {
    const bot = await newBot(), room = await newRoom(bot.id), folder = old ? bot.folder : join(bot.folder, "threads", room.threadId);
    await api("POST", `/api/bots/${bot.id}/skills/library`, { ids: ["abstract-writing"] });
    if (old) await olden(room);
    expect((await say(room, true)).cwd).toBe(folder);
    if (unmarked) {
      // as a room begun in 1.0.25 is saved: worked, no folder chosen, the bot's pin without a mark
      await fixture.stop();
      const groups = JSON.parse(readFileSync(groupsFile(), "utf8")) as any[], task = groups.find(group => group.id === room.id).tasks[0];
      delete task.ownRoomFolders;
      expect([task.pinnedCwd, task.procedurePins[bot.id].legacyRoomWorkspace]).toEqual([null, undefined]);
      writeFileSync(groupsFile(), JSON.stringify(groups));
      await fixture.restart(); await desktop();
    }
    const skill = (await api("GET", `/api/bots/${bot.id}/skills`)).skills[0].name as string;
    await api("PATCH", `/api/bots/${bot.id}/skills/${skill}`, { enabled: false });
    const saved = JSON.parse(readFileSync(groupsFile(), "utf8")).find((group: any) => group.id === room.id).tasks[0];
    expect(saved.procedurePins, "the room still has the bot's old skills").toEqual({});
    expect((await say(room, true)).cwd).toBe(folder);
  }, 240_000);

  it("a new room: a bot called for another person's line does not go on in the owner's session", async () => {
    const { first, second, room } = await newPair("Echo");
    await fixture.stop();
    const groups = JSON.parse(readFileSync(groupsFile(), "utf8")) as any[];
    groups.find(group => group.id === room.id).mentionChain = true;
    writeFileSync(groupsFile(), JSON.stringify(groups));
    await fixture.restart(); await desktop();
    await turns(room, 2, () => api("POST", `/api/groups/${room.id}/messages`, { text: `${CALL} hello` }, false));
    const [owners] = await turns(room, 1, () => api("POST", `/api/groups/${room.id}/messages`, { text: "Hello @Echo" }));
    const [, called] = await turns(room, 2, () => api("POST", `/api/groups/${room.id}/requests/${firstRequest(room, first.id)}/retry`, {}));
    const own = join(second.folder, "threads", room.threadId);
    expect([owners!.cwd, called!.cwd]).toEqual([own, own]);
    expect(called!.pid, "the called bot went on in the owner's engine process").not.toBe(owners!.pid);
    expect(called!.argv).not.toContain("--resume");
  }, 240_000);

  it.each(["secret", "connector"] as const)("a %s card another person's turn raised in 1.0.25: the owner's answer does not make it the owner's turn", async kind => {
    const bot = await newBot(), room = await newRoom(bot.id), own = join(bot.folder, "threads", room.threadId);
    await olden(room);
    await say(room, false);
    const card = await raiseCard(room, kind);
    // the owner writes before they answer the card, so the newest line of the room is theirs
    expect((await say(room, true)).cwd).toBe(bot.folder);
    const went = await answerCard(room, bot.id, card, kind);
    expect(went.cwd).toBe(own);
    expect(reaches(went)).toEqual({ notes: false, file: false });
    expect(Object.keys(went.mcpConfig?.mcpServers ?? {})).not.toContain("agents");
  }, 240_000);

  it("a card raised while the owner's Retry ran another person's older line is not the owner's either", async () => {
    const bot = await newBot(), room = await newRoom(bot.id);
    await olden(room);
    await say(room, false);
    const request = firstRequest(room, bot.id);
    // the owner's newer line stands before the Retry, so it is the newest line before the card too
    await say(room, true);
    await turn(room, () => api("POST", `/api/groups/${room.id}/requests/${request}/retry`, {}));
    const card = await raiseCard(room, "secret"), went = await answerCard(room, bot.id, card, "secret");
    expect(went.cwd).toBe(join(bot.folder, "threads", room.threadId));
    expect(reaches(went)).toEqual({ notes: false, file: false });
    expect(Object.keys(went.mcpConfig?.mcpServers ?? {})).not.toContain("agents");
  }, 240_000);

  it.each([["with no record left of it", false], ["with only an older owner's record left", true]])("a card another person's turn raised over a month ago, %s, is not the owner's", async (_name, kept) => {
    const bot = await newBot(), room = await newRoom(bot.id), month = 31 * 24 * 60 * 60 * 1000;
    await olden(room);
    if (kept) await say(room, true);
    await say(room, false);
    const card = await raiseCard(room, "secret");
    // a month passes while the app is closed; the owner's own request, when there is one, ended later than it began and is still kept
    const change = async <T>(work: (db: DatabaseSync) => T): Promise<T> => {
      await fixture.stop();
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
      try { return work(db); } finally { db.close(); await fixture.restart(); await desktop(); }
    };
    await change(db => {
      db.prepare("UPDATE room_requests SET created_at=created_at-?,dispatched_at=dispatched_at-?,finished_at=finished_at-? WHERE group_id=?").run(month, month, month, room.id);
      db.prepare("UPDATE room_requests SET finished_at=? WHERE group_id=? AND not_owner_audience=0").run(Date.now(), room.id);
      const row = db.prepare("SELECT json FROM messages WHERE id=?").get(card) as { json: string }, saved = JSON.parse(row.json);
      expect(typeof saved.at).toBe("number");
      db.prepare("UPDATE messages SET json=? WHERE id=?").run(JSON.stringify({ ...saved, at: saved.at - month }), card);
    });
    const requests = () => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 }); try { return db.prepare("SELECT not_owner_audience AS other FROM room_requests WHERE group_id=?").all(room.id).map(row => Number(row.other) === 1); } finally { db.close(); } };
    await expect.poll(() => ({ others: requests().includes(true), owners: requests().includes(false) }), { timeout: 30_000, message: "setup: the old request is pruned" }).toEqual({ others: false, owners: kept });
    expect((await say(room, true)).cwd).toBe(bot.folder);
    const went = await answerCard(room, bot.id, card, "secret");
    expect(went.cwd).toBe(join(bot.folder, "threads", room.threadId));
    expect(reaches(went)).toEqual({ notes: false, file: false });
    expect(Object.keys(went.mcpConfig?.mcpServers ?? {})).not.toContain("agents");
  }, 240_000);

  it("a card with no record left, in a room of 100,000 messages: the owner's answer does not hold the app up", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), many = 100_000;
    await olden(room);
    const cards: string[] = [];
    for (let n = 0; n < 2; n++) { await say(room, true); cards.push(await raiseCard(room, "secret")); }
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      // the room goes on for years, the owner and the bot in turn; the card's own request is pruned by then
      db.prepare("DELETE FROM room_requests WHERE group_id=?").run(room.id);
      const line = (role: string) => db.prepare("SELECT json FROM messages WHERE thread_id=? AND role=? ORDER BY rowid DESC LIMIT 1").get(room.threadId, role) as { json: string };
      const user = JSON.parse(line("user").json), answer = { ...JSON.parse(line("bot").json), kind: "text", secret: undefined };
      const add = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES (?,?,?,?,'text',?,?)");
      let parentId = cards[1]!;
      db.exec("BEGIN");
      for (let n = 0; n < many; n++) {
        const row = { ...(n % 2 ? answer : user), id: `long-${room.id}-${n}`, at: user.at + n, parentId, text: `Line ${n}. ${"words ".repeat(n % 2 ? 200 : 40)}` };
        delete row.requestId; delete row.sendId;
        add.run(room.threadId, row.id, row.at, row.role, row.text, JSON.stringify(row));
        parentId = row.id;
      }
      // the leaf and the indexes of the room are read from its lines again, as for a history an earlier version wrote
      db.prepare("DELETE FROM thread_state WHERE thread_id=?").run(room.threadId);
      db.prepare("DELETE FROM thread_key WHERE thread_id=?").run(room.threadId);
      db.exec("COMMIT");
    } finally { db.close(); await fixture.restart(); await desktop(); }
    await say(room, true);
    const checks = join(fixture.info.dataDir, "room-check.txt");
    rmSync(checks, { force: true });
    for (const card of cards) await answerCard(room, bot.id, card, "secret");
    // the check itself, not what else a room this long costs; as a share of the whole check, so a slow computer reads the same as a fast one
    const held = readFileSync(checks, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { longest: number; whole: number; turns: number });
    console.info(`[long room] the check held the app up ${held.map(one => `${Math.round(one.longest)} of ${Math.round(one.whole)} ms, ${one.turns} turns`).join(" and ")}`);
    expect(held).toHaveLength(2);
    // the first answer reads the room; the second one only what was written since
    expect(held[0]!.turns, "the app has its turn all through the check").toBeGreaterThanOrEqual(many / 1000);
    expect(held[0]!.longest / held[0]!.whole, "no one go is most of the check").toBeLessThan(0.5);
    expect(held[1]!.whole, "the room is not read twice").toBeLessThan(held[0]!.whole / 2);
  }, 240_000);

  /** The app stopped while the turns of one side in this room ran, and they were started again after it came back: they begin after their cards. */
  const startedAgain = async (room: Room, others: boolean) => {
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { expect(db.prepare("UPDATE room_requests SET dispatched_at=?1,finished_at=?1 WHERE verb='room_turn' AND group_id=?2 AND not_owner_audience=?3").run(Date.now(), room.id, others ? 1 : 0).changes).toBe(1); }
    finally { db.close(); await fixture.restart(); await desktop(); }
  };

  it.each([["a card of an earlier version", false], ["a card that names its request", true]])("%s, raised by another person's turn that was started again after a crash, is not the owner's", async (_name, named) => {
    const bot = await newBot(), room = await newRoom(bot.id);
    await olden(room);
    // the owner's older turn is the newest one that began before the card
    await say(room, true);
    await say(room, false);
    const card = await raiseCard(room, "secret", named);
    await startedAgain(room, true);
    expect((await say(room, true)).cwd).toBe(bot.folder);
    const went = await answerCard(room, bot.id, card, "secret");
    expect(went.cwd).toBe(join(bot.folder, "threads", room.threadId));
    expect(reaches(went)).toEqual({ notes: false, file: false });
    expect(Object.keys(went.mcpConfig?.mcpServers ?? {})).not.toContain("agents");
  }, 240_000);

  it("a card raised by the turn that went on after another person's card is not the owner's either", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), own = join(bot.folder, "threads", room.threadId);
    await olden(room);
    await say(room, false);
    const first = await raiseCard(room, "secret", true);
    await say(room, true);
    expect((await answerCard(room, bot.id, first, "secret")).cwd).toBe(own);
    const second = await raiseCard(room, "secret", true);
    await say(room, true);
    const went = await answerCard(room, bot.id, second, "secret");
    expect(went.cwd).toBe(own);
    expect(reaches(went)).toEqual({ notes: false, file: false });
  }, 240_000);

  it("a key card the owner's running turn asks for names that turn's request, and stays the owner's after a crash", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), gate = join(base, "gate");
    await olden(room);
    await say(room, false);
    rmSync(gate, { force: true });
    const before = seen().length;
    await api("POST", `/api/groups/${room.id}/messages`, { text: `${HOLD} hello` });
    await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(before + 1);
    const agents = seen()[before]!.mcpConfig?.mcpServers?.agents as { env: Record<string, string> };
    const asked = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: room.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agents.env)}` });
    const read = <T>(sql: string, ...values: string[]): T => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 }); try { return db.prepare(sql).get(...values) as T; } finally { db.close(); } };
    const running = read<{ id: string }>("SELECT id FROM room_requests WHERE verb='room_turn' AND group_id=? AND state='running'", room.id);
    expect(JSON.parse(read<{ json: string }>("SELECT json FROM messages WHERE id=?", asked.messageId).json)).toMatchObject({ kind: "secret", requestId: running.id });
    // the app ends while the turn runs; its card stays open
    await startedAgain(room, false);
    writeFileSync(gate, "");
    expect((await answerCard(room, bot.id, asked.messageId, "secret")).cwd).toBe(bot.folder);
  }, 240_000);

  /** Works on the saved messages and requests while the app is closed. */
  const offline = async <T>(work: (db: DatabaseSync) => T): Promise<T> => {
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try { return work(db); } finally { db.close(); await fixture.restart(); await desktop(); }
  };
  const agentTools = (at: Seen) => Object.keys(at.mcpConfig?.mcpServers ?? {}).includes("agents");

  it.each([["an earlier version's card", false], ["a card that names its request", true]])("%s of the owner's running turn stays the owner's while another person's message to that bot only waited", async (_name, named) => {
    const bot = await newBot(), room = await newRoom(bot.id), gate = join(base, "gate");
    await olden(room);
    rmSync(gate, { force: true });
    const before = seen().length;
    await api("POST", `/api/groups/${room.id}/messages`, { text: `${HOLD} hello` });
    await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(before + 1);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Me next", responderId: bot.id, sendId: randomUUID() }, false)).queued).toBe(true);
    const agents = seen()[before]!.mcpConfig?.mcpServers?.agents as { env: Record<string, string> };
    const card = (await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: room.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${turnSecret("MURAGE_COMMS_TOKEN", agents.env)}` })).messageId as string;
    writeFileSync(gate, "");
    await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(before + 3);
    await idle(room.id);
    if (!named) await offline(db => {
      const { requestId, ...saved } = JSON.parse((db.prepare("SELECT json FROM messages WHERE id=?").get(card) as { json: string }).json);
      expect(typeof requestId).toBe("string");
      db.prepare("UPDATE messages SET json=? WHERE id=?").run(JSON.stringify(saved), card);
    });
    const went = await answerCard(room, bot.id, card, "secret");
    expect(went.cwd).toBe(bot.folder);
    expect(reaches(went)).toEqual({ notes: true, file: true });
    expect(agentTools(went)).toBe(true);
    // the turn that went on is saved as the owner's too, so a card it raises is the owner's
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
    try { expect(db.prepare("SELECT not_owner_audience AS other FROM room_requests WHERE group_id=? AND verb='room_turn' ORDER BY rowid").all(room.id).map(row => Number(row.other))).toEqual([0, 1, 0]); } finally { db.close(); }
  }, 240_000);

  it.each([["an earlier version's key card", "secret", false], ["an earlier version's app card", "connector", false], ["a key card that names its request", "secret", true]] as const)("%s in a room of the owner alone stays the owner's over a month later", async (_name, kind, named) => {
    const bot = await newBot(), room = await newRoom(bot.id), month = 31 * 24 * 60 * 60 * 1000;
    await olden(room);
    await say(room, true);
    const card = await raiseCard(room, kind, named);
    await offline(db => {
      db.prepare("UPDATE room_requests SET created_at=created_at-?1,dispatched_at=dispatched_at-?1,finished_at=finished_at-?1 WHERE group_id=?2").run(month, room.id);
      const saved = JSON.parse((db.prepare("SELECT json FROM messages WHERE id=?").get(card) as { json: string }).json);
      expect(typeof saved.requestId).toBe(named ? "string" : "undefined");
      db.prepare("UPDATE messages SET json=? WHERE id=?").run(JSON.stringify({ ...saved, at: saved.at - month }), card);
    });
    const left = () => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 }); try { return Number((db.prepare("SELECT count(*) AS n FROM room_requests WHERE group_id=?").get(room.id) as { n: number }).n); } finally { db.close(); } };
    await expect.poll(left, { timeout: 30_000, message: "setup: the old request is pruned" }).toBe(0);
    const went = await answerCard(room, bot.id, card, kind);
    expect(went.cwd).toBe(bot.folder);
    expect(reaches(went)).toEqual({ notes: true, file: true });
    expect(agentTools(went)).toBe(true);
  }, 240_000);

  it.each([["an earlier version's card", false], ["a card that names its request", true]])("%s of the owner's first turn stays the owner's when that turn was started again after a crash", async (_name, named) => {
    const bot = await newBot(), room = await newRoom(bot.id);
    await olden(room);
    await say(room, true);
    const card = await raiseCard(room, "secret", named);
    await startedAgain(room, false);
    const went = await answerCard(room, bot.id, card, "secret");
    expect(went.cwd).toBe(bot.folder);
    expect(agentTools(went)).toBe(true);
  }, 240_000);

  it.each([["a phone paired with the demo code", true], ["the owner's own paired phone", false]])("%s in a room: its turn is saved and goes on as whose it is", async (_name, demo) => {
    const bot = await newBot(), room = await newRoom(bot.id), gate = join(base, "gate");
    await olden(room);
    const door: Server = createServer((req, res) => createProxyHandler({ harnessPort: Number(new URL(fixture.info.url).port), companionToken: String(process.env.MURAGE_TEST_DOOR_TOKEN), redeem: () => ({ error: "unused" }), serverName: () => "Fixture",
      authenticate: given => given === "device" ? { id: "phone", cloudDesktopAccess: false, ...(demo ? { demo: true } : {}) } : null } as Parameters<typeof createProxyHandler>[0])(req, res));
    await new Promise<void>(done => door.listen(0, "127.0.0.1", done));
    const write = async (text: string) => {
      const sent = await fetch(`http://127.0.0.1:${(door.address() as AddressInfo).port}/api/groups/${room.id}/messages`, { method: "POST", headers: { authorization: "Bearer device", "content-type": "application/json" }, body: JSON.stringify({ text }) }), body = await sent.text();
      expect(sent.status, body).toBe(202);
      return JSON.parse(body);
    };
    const marks = () => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 }); try {
      return { turns: db.prepare("SELECT not_owner_audience AS other FROM room_requests WHERE group_id=? AND verb='room_turn' ORDER BY rowid").all(room.id).map(row => Number(row.other) === 1),
        lines: db.prepare("SELECT json FROM messages WHERE thread_id=? AND role='user' ORDER BY rowid").all(room.threadId).map(row => JSON.parse(String(row.json)).origin) };
    } finally { db.close(); } };
    const whose = (at: Seen) => {
      expect(at.cwd).toBe(demo ? join(bot.folder, "threads", room.threadId) : bot.folder);
      expect(agentTools(at)).toBe(!demo);
    };
    const origin = demo ? "unproven" : "companion";
    try {
      whose(await turn(room, () => write("Hello from the phone")));
      expect(marks()).toEqual({ turns: [demo], lines: [origin] });
      // one that waits behind the owner's turn is saved the same
      rmSync(gate, { force: true });
      const before = seen().length;
      await api("POST", `/api/groups/${room.id}/messages`, { text: `${HOLD} hello` });
      await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(before + 1);
      expect((await write("Hello again")).queued).toBe(true);
      writeFileSync(gate, "");
      await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(before + 3);
      await idle(room.id);
      whose(seen()[before + 2]!);
      expect(marks()).toEqual({ turns: [demo, false, demo], lines: [origin, "desktop", origin] });
      // after a restart the owner runs the phone's turn once more: it is still the phone's
      await fixture.restart(); await desktop();
      whose(await turn(room, () => api("POST", `/api/groups/${room.id}/requests/${firstRequest(room, bot.id)}/retry`, {})));
      expect((await say(room, true)).cwd).toBe(bot.folder);
    } finally { door.closeAllConnections(); door.close(); }
  }, 240_000);

  /** The line the newest turn of the bot in this room is saved as answering, and whose turn it is saved as. */
  const lastSaved = (room: Room) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 }); try {
    const row = db.prepare("SELECT source_message_id AS source, not_owner_audience AS other FROM room_requests WHERE group_id=? AND verb='room_turn' ORDER BY rowid DESC LIMIT 1").get(room.id) as { source: string | null; other: number };
    return { source: row.source, other: Number(row.other) === 1 };
  } finally { db.close(); } };
  const newestLine = (room: Room): string => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 }); try {
    return (db.prepare("SELECT id FROM messages WHERE thread_id=? AND role='user' ORDER BY rowid DESC LIMIT 1").get(room.threadId) as { id: string }).id;
  } finally { db.close(); } };
  /** More than the retention time passes while the app is closed: the room's requests are pruned, the card stays. */
  const monthLater = async (room: Room, card: string) => {
    const month = 31 * 24 * 60 * 60 * 1000;
    await offline(db => {
      db.prepare("UPDATE room_requests SET created_at=created_at-?1,dispatched_at=dispatched_at-?1,finished_at=finished_at-?1 WHERE group_id=?2").run(month, room.id);
      const saved = JSON.parse((db.prepare("SELECT json FROM messages WHERE id=?").get(card) as { json: string }).json);
      db.prepare("UPDATE messages SET json=? WHERE id=?").run(JSON.stringify({ ...saved, at: saved.at - month }), card);
    });
    const left = () => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 }); try { return Number((db.prepare("SELECT count(*) AS n FROM room_requests WHERE group_id=?").get(room.id) as { n: number }).n); } finally { db.close(); } };
    await expect.poll(left, { timeout: 30_000, message: "setup: the old requests are pruned" }).toBe(0);
  };

  it.each([["an earlier version's card", false], ["a card that names its request", true]])("%s of another person's line run again by the owner's Retry, with a newer owner line before it, is not the owner's over a month later", async (_name, named) => {
    const bot = await newBot(), room = await newRoom(bot.id);
    await olden(room);
    await say(room, false);
    const request = firstRequest(room, bot.id);
    await say(room, true);
    await turn(room, () => api("POST", `/api/groups/${room.id}/requests/${request}/retry`, {}));
    const card = await raiseCard(room, "secret", named);
    await monthLater(room, card);
    // the owner still answers it on the desktop; the turn that goes on has the other person's rights
    const went = await answerCard(room, bot.id, card, "secret");
    expect(went.cwd).toBe(join(bot.folder, "threads", room.threadId));
    expect(reaches(went)).toEqual({ notes: false, file: false });
    expect(agentTools(went)).toBe(false);
    expect(lastSaved(room)).toEqual({ source: null, other: true });
  }, 240_000);

  it.each([["an earlier version's card", false], ["a card that names its request", true]])("%s the owner answers after another person's newer line keeps the owner's own line, also when its start is refused over its memory", async (_name, named) => {
    const bot = await newBot(), room = await newRoom(bot.id);
    await olden(room);
    await say(room, true);
    const line = newestLine(room), card = await raiseCard(room, "secret", named);
    await say(room, false);
    expect(newestLine(room)).not.toBe(line);
    const refused = join(fixture.info.dataDir, "refused");
    rmSync(refused, { force: true });
    writeFileSync(join(fixture.info.dataDir, "refuse-second"), "1");
    const went = await answerCard(room, bot.id, card, "secret");
    expect(existsSync(refused), "setup: the first start was not refused").toBe(true);
    expect({ cwd: went.cwd, agents: agentTools(went), ...reaches(went), ...lastSaved(room) }).toEqual({ cwd: bot.folder, agents: true, notes: true, file: true, source: line, other: false });
  }, 240_000);

  it("another person's card answered after the owner's newer line keeps that person's line", async () => {
    const bot = await newBot(), room = await newRoom(bot.id);
    await olden(room);
    await say(room, false);
    const line = newestLine(room), card = await raiseCard(room, "secret", true);
    await say(room, true);
    const went = await answerCard(room, bot.id, card, "secret");
    expect({ cwd: went.cwd, agents: agentTools(went), ...lastSaved(room) }).toEqual({ cwd: join(bot.folder, "threads", room.threadId), agents: false, source: line, other: true });
  }, 240_000);

  /** Lines of the owner and the bot, saved in the room behind what is there. */
  const longer = (room: Room, lines: number) => offline(db => {
    const last = db.prepare("SELECT id,seq FROM messages WHERE thread_id=? ORDER BY rowid DESC LIMIT 1").get(room.threadId) as { id: string; seq: number | null };
    const add = db.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json,seq) VALUES(?,?,?,?,'text',?,?,?)");
    let parentId = last.id;
    db.exec("BEGIN");
    for (let n = 1; n <= lines; n++) {
      const role = n % 2 ? "user" : "bot", id = randomUUID(), at = Date.now(), text = `Earlier line ${n} `.repeat(role === "bot" ? 40 : 8);
      add.run(room.threadId, id, at, role, text, JSON.stringify({ id, at, parentId, role, kind: "text", text, ...(role === "user" ? { origin: "desktop" } : {}) }), last.seq === null ? null : last.seq + n);
      parentId = id;
    }
    db.prepare("INSERT INTO thread_state(thread_id,active_leaf_id) VALUES(?1,?2) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id=?2").run(room.threadId, parentId);
    db.exec("COMMIT");
  });

  it("an old card answered in a long room of the owner alone goes on as the owner's, without the whole conversation being read", async () => {
    const lines = 4_000, bot = await newBot(), room = await newRoom(bot.id);
    await olden(room);
    await say(room, true);
    const card = await raiseCard(room, "secret");
    await monthLater(room, card);
    await longer(room, lines);
    const rows = join(fixture.info.dataDir, "rows-read");
    writeFileSync(join(fixture.info.dataDir, "count-rows"), room.threadId);
    await expect.poll(() => existsSync(rows), { timeout: 5_000 }).toBe(true);
    const went = await answerCard(room, bot.id, card, "secret");
    await new Promise(done => setTimeout(done, 200));
    expect(reaches(went)).toEqual({ notes: true, file: true });
    expect(lastSaved(room).other).toBe(false);
    expect(Number(readFileSync(rows, "utf8")), "rows of the room read for one answer").toBeLessThan(lines);
  }, 240_000);

  it("a card the owner's own turn raised still goes on as the owner's turn", async () => {
    const bot = await newBot(), room = await newRoom(bot.id);
    await olden(room);
    await say(room, false);
    await say(room, true);
    const card = await raiseCard(room, "secret");
    expect((await answerCard(room, bot.id, card, "secret")).cwd).toBe(bot.folder);
  }, 240_000);

  it("a card another person's turn raised does not go on in the session of a card the owner's turn raised", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), own = join(bot.folder, "threads", room.threadId);
    // with memory off nothing but the session's own audience keeps the two apart
    const memory = (mode: string) => api("POST", "/api/memory/action", { action: "configure", mode });
    await memory("off");
    try {
      await say(room, true);
      const mine = await raiseCard(room, "secret");
      await say(room, false);
      const theirs = await raiseCard(room, "secret");
      await say(room, true);
      const owners = await answerCard(room, bot.id, mine, "secret"), other = await answerCard(room, bot.id, theirs, "secret");
      expect([owners.cwd, other.cwd]).toEqual([own, own]);
      expect(other.pid, "it went on in the owner's engine process").not.toBe(owners.pid);
      expect(other.argv, "it went on in the owner's session").not.toContain("--resume");
    } finally { await memory("active"); }
  }, 240_000);

  it("a called bot whose start was refused over its memory is tried again as the same turn, not as the owner's", async () => {
    const { first, second, room } = await newPair("Echo");
    await olden(room, { mentionChain: true });
    await turns(room, 2, () => api("POST", `/api/groups/${room.id}/messages`, { text: `${CALL} hello` }, false));
    const request = firstRequest(room, first.id);
    await say(room, true);
    writeFileSync(join(fixture.info.dataDir, "refuse-second"), "2");
    const [, called] = await turns(room, 2, () => api("POST", `/api/groups/${room.id}/requests/${request}/retry`, {}));
    expect(existsSync(join(fixture.info.dataDir, "refused")), "setup: the called bot's first start was not refused").toBe(true);
    expect(called!.cwd).toBe(join(second.folder, "threads", room.threadId));
    expect(reaches(called!)).toEqual({ notes: false, file: false });
    expect(Object.keys(called!.mcpConfig?.mcpServers ?? {})).not.toContain("agents");
  }, 240_000);

  it.each<[string, (folder: string) => string]>([
    ["the bot's whole folder", folder => folder],
    ["the bot's memory folder", folder => { mkdirSync(join(folder, "memory"), { recursive: true }); return join(folder, "memory"); }],
    ["the folder of every bot", folder => dirname(folder)],
    ["a link to the bot's folder", folder => { const link = join(base, `link-${++count}`); symlinkSync(folder, link); return link; }],
  ])("%s chosen for a room: only the owner's turns work in it", async (_name, choose) => {
    const bot = await newBot(), room = await newRoom(bot.id), chosen = choose(bot.folder), own = join(bot.folder, "threads", room.threadId);
    await api("PATCH", `/api/groups/${room.id}`, { cwd: chosen });
    const early = await say(room, false), owners = await say(room, true), other = await say(room, false), last = await say(room, true);
    expect([early.cwd, other.cwd]).toEqual([own, own]);
    for (const at of [early, other]) {
      expect(reaches(at)).toEqual({ notes: false, file: false });
      const told = JSON.stringify([at.prompt, at.systemPrompt]);
      expect(told).toContain(join(own, "outputs"));
      expect(told).not.toContain(join(chosen, "outputs"));
    }
    // the owner's choice still stands, on the record and on their turns
    expect([owners.cwd, last.cwd].map(folder => realpathSync(folder))).toEqual([realpathSync(chosen), realpathSync(chosen)]);
    expect(JSON.parse(readFileSync(groupsFile(), "utf8")).find((group: any) => group.id === room.id).tasks[0].pinnedCwd).toBe(chosen);
  }, 180_000);

  it("after another person's turn the Files panel of a room shows the folder the owner chose", async () => {
    const bot = await newBot(), room = await newRoom(bot.id);
    await api("PATCH", `/api/groups/${room.id}`, { cwd: bot.folder });
    const shown = async () => (await api("GET", `/api/workspace-files/root?botId=${bot.id}&threadId=${room.threadId}`)).displayPath;
    await say(room, true);
    expect(await shown()).toBe(bot.folder);
    expect((await say(room, false)).cwd).toBe(join(bot.folder, "threads", room.threadId));
    await expect.poll(shown, { timeout: 5_000 }).toBe(bot.folder);
  }, 180_000);

  it("a room whose chosen folder is one bot's: another person's turn of the other bot does not work there either", async () => {
    const { first, second, room } = await newPair("Foxtrot");
    await api("PATCH", `/api/groups/${room.id}`, { cwd: first.folder });
    const [other] = await turns(room, 1, () => api("POST", `/api/groups/${room.id}/messages`, { text: "Hello @Foxtrot" }, false));
    expect(other!.cwd).toBe(join(second.folder, "threads", room.threadId));
    expect(reaches(other!)).toEqual({ notes: false, file: false });
  }, 180_000);

  it("a project whose folder is the bot's whole folder: only the owner's turns work in it", async () => {
    const bot = await newBot();
    const made = await api("POST", "/api/projects", { clientId: "room-folder-notes", purpose: "Notes", mode: "bots", members: [bot.id], leadBotId: bot.id });
    const room = (await api("GET", "/api/bots?messages=0")).groups.find((group: any) => group.id === made.group.id) as Room;
    await api("PATCH", `/api/groups/${room.id}`, { cwd: bot.folder });
    const owners = await say(room, true), other = await say(room, false);
    expect(owners.cwd).toBe(bot.folder);
    expect(other.cwd).not.toBe(bot.folder);
    expect(reaches(other)).toEqual({ notes: false, file: false });
  }, 180_000);
});
