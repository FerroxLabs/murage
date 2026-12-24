// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-roomfolder: which folder a room turn's engine works in (server/index.ts runGroupMemberTurnDispatch). The owner's turns keep the folder
// they had; any other turn works in the room's own folder. Real server and room route; only the engine is a fixture, and it records
// the folder it was started in and what it finds there.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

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
    // the owner's next turn: the folder it has had since 1.0.25
    const last = await say(room, true);
    expect(last.cwd).toBe(bot.folder);
    expect(reaches(last)).toEqual({ notes: true, file: true });
    // and once more, now that the room is marked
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
    await say(room, true);
    const phone = await turn(room, () => api("POST", `/api/groups/${room.id}/messages`, { text: "Hello from a phone" }, { "x-murage-companion": "1" }));
    expect(phone.cwd).toBe(join(bot.folder, "threads", room.threadId));
    expect(reaches(phone)).toEqual({ notes: false, file: false });
  }, 180_000);

  it("the owner's Retry of another person's line runs as that person's", async () => {
    const bot = await newBot(), room = await newRoom(bot.id), own = join(bot.folder, "threads", room.threadId), gate = join(base, "gate"), words = "Words to run again";
    rmSync(gate, { force: true });
    const before = seen().length;
    await api("POST", `/api/groups/${room.id}/messages`, { text: `${HOLD} hello` });
    await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(before + 1);
    const queued = await api("POST", `/api/groups/${room.id}/messages`, { text: words }, false);
    expect(queued.queued).toBe(true);
    writeFileSync(gate, "");
    await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(before + 2);
    await idle(room.id);
    // the owner's own turn in between, so the newest turn of the room is the owner's when Retry is pressed
    const owners = await say(room, true);
    const again = await turn(room, () => api("POST", `/api/groups/${room.id}/requests/${queued.queueId}/retry`, {}));
    expect(JSON.stringify(again.prompt)).toContain(words);
    expect([seen()[before + 1]!.cwd, again.cwd]).toEqual([own, own]);
    expect(reaches(again)).toEqual({ notes: false, file: false });
    expect(owners.cwd).toBe(bot.folder);
  }, 180_000);

  it.each([["by name", "Hello @Delta"], ["by everyone", "@everyone hello"], ["by the first bot's reply", `${CALL} hello`]])("two bots and no owner turn: the second bot, called %s, works in the room's own folder", async (_way, text) => {
    const first = await newBot(), second = await newBot(text.startsWith(CALL) ? "Echo" : text.includes("@Delta") ? "Delta" : undefined);
    const room = (await api("POST", "/api/groups", { name: `Room ${++count}`, memberIds: [first.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: first.id } } })).group as Room;
    if (text.startsWith(CALL)) {
      // a room from before the turn engine: a bot's reply may call another bot
      await fixture.stop();
      const groups = JSON.parse(readFileSync(groupsFile(), "utf8")) as any[];
      groups.find(group => group.id === room.id).mentionChain = true;
      writeFileSync(groupsFile(), JSON.stringify(groups));
      await fixture.restart(); await desktop();
    }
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
    const first = await newBot(), second = await newBot("Echo");
    const room = (await api("POST", "/api/groups", { name: `Room ${++count}`, memberIds: [first.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: first.id } } })).group as Room;
    await fixture.stop();
    const groups = JSON.parse(readFileSync(groupsFile(), "utf8")) as any[];
    groups.find(group => group.id === room.id).mentionChain = true;
    writeFileSync(groupsFile(), JSON.stringify(groups));
    await fixture.restart(); await desktop();
    const start = seen().length;
    await api("POST", `/api/groups/${room.id}/messages`, { text: `${CALL} hello` }, false);
    await expect.poll(() => seen().length, { timeout: 30_000 }).toBe(start + 2);
    await idle(room.id);
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
    let request: string;
    try { request = (db.prepare("SELECT id FROM room_requests WHERE verb='room_turn' AND group_id=? AND to_bot_id=? ORDER BY rowid LIMIT 1").get(room.id, first.id) as { id: string }).id; } finally { db.close(); }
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
});
