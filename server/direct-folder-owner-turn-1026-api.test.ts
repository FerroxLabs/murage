// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-directfolder: which folder a direct chat's engine works in (server/workspace.ts chooseTurnFolder). An engine opens and edits the files of
// its working folder with no card, so when the owner chose a folder that holds the bot's notes or other chats, only a turn proven the
// owner's works there; any other turn works in this chat's own folder. Real server and routes; only the engine is a fixture, and it
// records the folder it was started in, the folders it was given and the session it resumed.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
type Seen = { pid: number; cwd: string; argv: string[]; prompt: unknown; systemPrompt: string | null };
type Bot = { id: string; threadId: string; folder: string; other: string };
type Level = "ask" | "auto" | "full";

describe.skipIf(process.platform === "win32")("the folder a direct chat's turn works in", () => {
  let fixture: VerificationServer, base: string, headers: Record<string, string>, model: string, count = 0;
  const api = async (method: string, path: string, body?: unknown, owner = true) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...(owner ? headers : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    expect(response.status, `${method} ${path} ${text.slice(0, 400)}`).toBeLessThan(300);
    return JSON.parse(text) as any;
  };
  const history = () => join(fixture.info.dataDir, "turns.jsonl");
  const seen = (): Seen[] => existsSync(history()) ? readFileSync(history(), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
  const record = async (id: string) => (await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === id);
  /** The one engine turn `send` starts. */
  const turn = async (bot: Bot, send: () => Promise<unknown>): Promise<Seen> => {
    const before = seen().length;
    await send();
    await expect.poll(() => seen().length, { timeout: 60_000, message: "the engine never started" }).toBeGreaterThan(before);
    await expect.poll(async () => Boolean((await record(bot.id)).busy), { timeout: 30_000 }).toBe(false);
    return seen()[before]!;
  };
  /** Said in the chat by the owner's app, or by a caller with no proof that it is the owner. */
  const say = (bot: Bot, owner: boolean, threadId = bot.threadId) => turn(bot, () => api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: `Hello number ${++count}` }, owner));
  const newBot = async (cwd: (folder: string, other: string) => string, level: Level = "ask"): Promise<Bot> => {
    const made = (await api("POST", "/api/bots", { name: `Alpha ${++count}`, modelSelection: { instanceId: "fixtureClaude", model } })).bot as { id: string; threadId: string };
    // the level while the bot has one chat; the chats made below take it
    await api("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false, autoApprove: level !== "ask", ...(level === "full" ? { fullAccess: true, acknowledgeFullAccess: true } : {}) });
    const other = (await api("POST", `/api/bots/${made.id}/tasks`, { title: "Other chat" })).task.threadId as string;
    const folder = join(realpathSync(fixture.info.dataDir), "workspaces", made.id);
    mkdirSync(join(folder, "memory"), { recursive: true }); mkdirSync(join(folder, "threads", other), { recursive: true });
    writeFileSync(join(folder, "MEMORY.md"), "# Memory\n\n- The gate word is blue.\n");
    writeFileSync(join(folder, "threads", other, "plan.txt"), "The gate word is green.\n");
    const threadId = (await api("POST", `/api/bots/${made.id}/tasks`, { title: "This chat" })).task.threadId as string;
    await api("PATCH", `/api/bots/${made.id}`, { cwd: cwd(folder, other) });
    const chat = (await record(made.id)).tasks.find((task: any) => task.threadId === threadId);
    expect([Boolean(chat.autoApprove), Boolean(chat.fullAccess)]).toEqual([level !== "ask", level === "full"]);
    return { id: made.id, threadId, folder, other };
  };
  /** What the engine's own folder rule opens with no card: anything in its working folder or a folder it was given. */
  const open = (at: Seen, bot: Bot) => {
    const roots = [at.cwd, ...at.argv.flatMap((arg, i) => arg === "--add-dir" && at.argv[i + 1] ? [at.argv[i + 1]!] : [])].map(dir => realpathSync(dir));
    const inside = (path: string) => roots.some(root => { const rel = relative(root, path); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); });
    return { "read or edit MEMORY.md": inside(join(bot.folder, "MEMORY.md")), "read another chat's file": inside(join(bot.folder, "threads", bot.other, "plan.txt")), "write into memory/": inside(join(bot.folder, "memory", "note.md")) };
  };
  const NOTHING = { "read or edit MEMORY.md": false, "read another chat's file": false, "write into memory/": false };
  const ALL = { "read or edit MEMORY.md": true, "read another chat's file": true, "write into memory/": true };
  const own = (bot: Bot, threadId = bot.threadId) => join(bot.folder, "threads", threadId);
  const resumed = (at: Seen) => at.argv.includes("--resume");

  beforeAll(async () => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "direct-folder-")));
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.fixtureClaude={driver:'claudeAgent',displayName:'Recording fixture',config:{cli:${JSON.stringify(FAKE_CLAUDE)}},
        environment:{FAKE_CLAUDE_DUMP:path.join(process.env.MURAGE_DATA_DIR,'turn.json'),FAKE_CLAUDE_DUMP_EACH_TURN:'1',FAKE_CLAUDE_DUMP_HISTORY:path.join(process.env.MURAGE_DATA_DIR,'turns.jsonl')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "fixtureClaude").models.options[0].id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); if (base) rmSync(base, { recursive: true, force: true }); });

  it.each<Level>(["ask", "auto", "full"])("the bot's whole folder chosen, at %s: only the owner's turns work in it", async level => {
    const bot = await newBot(folder => folder, level);
    const first = await say(bot, true);
    expect(first.cwd).toBe(bot.folder);
    expect(open(first, bot)).toEqual(ALL);
    const other = await say(bot, false);
    expect(open(other, bot)).toEqual(NOTHING);
    expect(other.cwd).toBe(own(bot));
    expect(resumed(other)).toBe(false);
    // the owner's choice is still there, on the record and on the next turn
    expect((await record(bot.id)).tasks.find((task: any) => task.threadId === bot.threadId).cwd).toBe(bot.folder);
    const last = await say(bot, true);
    expect(last.cwd).toBe(bot.folder);
  }, 180_000);

  it("after somebody else's turn the Files panel shows the folder the owner chose, and the file that turn made still opens", async () => {
    const bot = await newBot(folder => folder), files = `botId=${bot.id}&threadId=${bot.threadId}`;
    const shown = async () => (await api("GET", `/api/workspace-files/root?${files}`)).displayPath;
    await say(bot, true);
    expect(await shown()).toBe(bot.folder);
    const other = await turn(bot, () => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Please __fixture_write_output__:outputs/that-turn.md" }, false));
    expect(other.cwd).toBe(own(bot));
    const saved = async () => (await api("GET", `/api/artifacts?botId=${bot.id}`)).items.find((item: any) => item.threadId === bot.threadId);
    await expect.poll(saved, { timeout: 20_000, message: "the file that turn made was not saved" }).toBeTruthy();
    await expect.poll(shown, { timeout: 5_000 }).toBe(bot.folder);
    expect((await fetch(`${fixture.info.url}/api/artifacts/${(await saved()).id}/download`, { headers })).status).toBe(200);
  }, 180_000);

  it("a chat somebody else starts: its own folder, then the owner's turn in the folder the owner chose", async () => {
    const bot = await newBot(folder => folder);
    const other = await say(bot, false);
    expect(open(other, bot)).toEqual(NOTHING);
    expect(other.cwd).toBe(own(bot));
    expect((await say(bot, true)).cwd).toBe(bot.folder);
  }, 180_000);

  it.each<[string, (folder: string, other: string) => string]>([
    ["the bot's memory folder", folder => join(folder, "memory")],
    ["another chat's folder", (folder, other) => join(folder, "threads", other)],
    ["the folder of every bot", folder => dirname(folder)],
    ["the app's data folder", folder => dirname(dirname(folder))],
    ["a link to the bot's folder", folder => { const link = join(base, `link-${++count}`); symlinkSync(folder, link); return link; }],
  ])("%s chosen: somebody else's turn works in the chat's own folder", async (_name, choose) => {
    const bot = await newBot(choose);
    const other = await say(bot, false);
    expect(open(other, bot)).toEqual(NOTHING);
    expect(other.cwd).toBe(own(bot));
  }, 180_000);

  it("a folder of the owner's that holds none of this stays everybody's", async () => {
    const chosen = join(base, "chosen"); mkdirSync(chosen);
    const bot = await newBot(() => chosen);
    const folders: string[] = [];
    for (const owner of [true, false, true]) folders.push((await say(bot, owner)).cwd);
    expect(folders).toEqual([chosen, chosen, chosen]);
  }, 180_000);

  it.each<Level>(["ask", "auto"])("a webhook at %s works in its own chat's folder and is given no other", async level => {
    const bot = await newBot(folder => folder, level);
    const url = (await api("POST", "/api/webhooks", { name: `Incoming ${++count}`, prompt: "Hello", botId: bot.id })).credential.url as string;
    const at = await turn(bot, async () => expect((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(202));
    expect(open(at, bot)).toEqual(NOTHING);
    expect(dirname(at.cwd)).toBe(join(bot.folder, "threads"));
  }, 180_000);

  it("the owner's own routine keeps the folder the owner chose", async () => {
    const bot = await newBot(folder => folder);
    const routine = (await api("POST", "/api/routines", { botId: bot.id, name: "Notes", prompt: "Hello", enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } })).routine;
    expect((await turn(bot, () => api("POST", `/api/routines/${routine.id}/run`))).cwd).toBe(bot.folder);
  }, 180_000);

  it("somebody else's turn is told to leave its files in the chat's own folder", async () => {
    const bot = await newBot(folder => folder);
    const at = await say(bot, false), told = JSON.stringify([at.prompt, at.systemPrompt]);
    expect(told).toContain(join(own(bot), "outputs"));
    expect(told).not.toContain(join(bot.folder, "outputs"));
  }, 180_000);
});
