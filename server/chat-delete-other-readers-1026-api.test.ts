// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// D1 (Sean, board :19883 and :20686 (D); MAIN r322, r324). A bot answers in chat A and repeats the words in a chat or room the owner keeps;
// the owner deletes A. The kept reply stays on the owner's screen and in the owner's search, and the bot that wrote it may still be handed
// it in its own direct chat. No other bot is handed it, and no bot in a room, in the prompt or by a memory tool (as public 1.0.25).
// Real server, the owner's routes, what the engine stand-in is handed and what the memory tools answer it. Synthetic text only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const WORD: Record<string, string> = { room: "PLOVER6604", direct: "QUILL7731", project: "WREN7712", wholeroom: "HERON8823", wholebot: "SWIFT9934", page: "EGRET5521" };
const PLAIN = "MAGPIE9001";
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const signIn = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
type Handed = { tag: string; botId: string; prompt: string; tools: Record<string, { status: number; result: unknown }> };
const handed = (): Handed[] => {
  const file = join(fixture.info.dataDir, "handed.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const engine = `void (async () => {
    const env = turn.integrations?.memory?.env, prompt = [turn.system, JSON.stringify(turn.memoryContext ?? null), turn.text].join('\\n');
    const [, verb, tag] = [...String(turn.text ?? '').matchAll(/(TEACH|KEEP|PLAIN|ASK) \\[([\\w.]+)\\]/g)].at(-1) ?? [];
    const word = (${JSON.stringify(WORD)})[String(tag).split('.')[0]];
    const call = async (route, body) => { for (let i = 0; ; i++) {
      const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env) }, body: JSON.stringify(body) });
      const result = await response.json().catch(() => null);
      if (response.status !== 409 || i >= 80) return { status: response.status, result };
      await new Promise(done => setTimeout(done, 250));
    } };
    const comms = turn.integrations?.agents?.env;
    const page = async (route, body) => { const response = await fetch(new URL(route, comms.MURAGE_HARNESS_URL), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', comms) }, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) }; };
    // a KEEP turn that names rooms reads each with the bot's own venue tool
    const seen = [prompt];
    if (verb === 'KEEP') for (const [, venueId] of String(turn.text).slice(String(turn.text).lastIndexOf('KEEP [')).matchAll(/ROOM=([\\w-]+)/g)) seen.push(JSON.stringify(await page('/api/internal/venue/read-messages', { venueId })));
    const tools = verb !== 'ASK' || !env ? {} : { ...(comms?.MURAGE_PROJECT_ROLE ? { page: await page('/api/internal/project/read-messages', {}) } : {}), search: await call('/api/internal/memory/search', { query: 'bakery stand', limit: 10 }),
      plain: await call('/api/internal/memory/search', { query: 'ledger colour', limit: 10 }), thread: await call('/api/internal/memory/thread-search', { query: 'bakery stand' }) };
    const reply = verb === 'TEACH' ? 'For the bakery stand I would call it **' + word + '**.' : verb === 'PLAIN' ? 'The ledger colour is ${PLAIN} today.'
      : verb === 'KEEP' ? (seen.join().includes(word) ? 'Earlier I picked ' + word + ' for the bakery stand.' : 'I do not know.') : 'noted';
    saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'handed.jsonl'), JSON.stringify({ tag, botId: turn.integrations?.agents?.env?.MURAGE_BOT_ID, prompt, tools }) + '\\n');
    emit({ type: 'item.completed', itemType: 'assistant_text', origin: 'engine', text: reply, threadId: turn.threadId, turnId });
    active.delete(turn.threadId);
    emit({ type: 'turn.completed', ok: true, threadId: turn.threadId, turnId });
  })(); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path'); const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url, context);
      const source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import { turnSecret as saveSecret } from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url), 'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('engine stand-in anchor changed');
      return { format: 'module-typescript', shortCircuit: true, source: source.replaceAll(${JSON.stringify(anchor)}, () => ${JSON.stringify(engine)}) };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL("./testing/fake-late-terminal-driver.ts", import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.late = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_MEMORY_MCP: '1' } };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  await signIn();
}, 180_000);
afterAll(async () => { await fixture?.close(); });

type Bot = { id: string; name: string };
type Room = { id: string; threadId: string };
const makeBot = async (name: string): Promise<Bot> => {
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "late", model: "late-1" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await raiseLevel(api, made.body.bot.id, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  return { id: made.body.bot.id, name };
};
const makeRoom = async (name: string, members: Bot[], extra: Record<string, unknown> = {}): Promise<Room> => {
  const made = await api("POST", "/api/groups", { name, memberIds: members.map(bot => bot.id), setup: { bulletin: "", defaultResponder: { kind: "member", botId: members[0]!.id } }, ...extra });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.group;
};
const newChat = async (bot: Bot) => (await api("POST", `/api/bots/${bot.id}/tasks`, {})).body.task.threadId as string;
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const busy = async () => { const all = (await api("GET", "/api/bots?messages=0")).body; return all.bots.some((bot: any) => bot.busy) || (all.groups ?? []).some((group: any) => group.working || group.busyBotId); };
/** One owner turn, run to its end; what the engine was handed for it. */
const turn = async (path: string, body: Record<string, unknown>, tag: string, bot: Bot): Promise<Handed> => {
  expect((await api("POST", path, body)).status, `SETUP ${tag} is taken`).toBeLessThan(300);
  await expect.poll(() => handed().some(row => row.tag === tag), { timeout: 45_000, interval: 150, message: `SETUP ${tag} reached the engine` }).toBe(true);
  await expect.poll(busy, { timeout: 30_000, interval: 150 }).toBe(false);
  const row = handed().find(one => one.tag === tag)!;
  expect(row.botId, `SETUP ${tag} ran as ${bot.name}`).toBe(bot.id);
  return row;
};
const direct = async (bot: Bot, tag: string, text: string, threadId?: string) => turn(`/api/bots/${bot.id}/messages`, { threadId: threadId ?? await newChat(bot), text: `${text.replace("[]", `[${tag}]`)}` }, tag, bot);
const inRoom = (room: Room, bot: Bot, tag: string, text: string) => turn(`/api/groups/${room.id}/messages`, { text: `@${bot.name} ${text.replace("[]", `[${tag}]`)}` }, tag, bot);
const ROOMS = 3, REPLIES = 4;
const ASK = "ASK [] What was the stand called?";
/** Where a turn was handed the word: its prompt, or a memory tool's answer. */
const places = (row: Handed, word: string) => {
  for (const tool of Object.values(row.tools)) expect(tool.status, `SETUP the tools answer: ${JSON.stringify(row.tools).slice(0, 600)}`).toBe(200);
  return [...row.prompt.includes(word) ? ["prompt"] : [], ...Object.entries(row.tools).filter(([, tool]) => JSON.stringify(tool.result).includes(word)).map(([name]) => name)];
};
const denyRows = () => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return JSON.stringify(["memory_deny_point", "memory_deny_session", "memory_deny_object"].map(table => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE revoke_id IN (SELECT revoke_id FROM memory_deny_point WHERE reason='deleted-chat-reply')`).get())); } finally { db.close(); }
};
const ownerFinds = async (word: string) => JSON.stringify((await api("GET", `/api/search?q=${word}`)).body ?? null);

it("KEPT ROOM: after chat A is deleted no bot is handed the kept reply, the one that wrote it included; the owner and the room's other reply keep theirs", async () => {
  const word = WORD.room!, writer = await makeBot("Alder"), other = await makeBot("Birch");
  const room = await makeRoom("Stand desk", [writer, other]);
  await inRoom(room, writer, "room.plain", "PLAIN [] Which ledger colour today?");
  const gone = await newChat(writer);
  await direct(writer, "room.teach", "TEACH [] I need a name for a small bakery stand.", gone);
  await inRoom(room, writer, "room.keep", "KEEP [] Remind me of the stand name.");
  const shown = await messages(room.threadId), kept = shown.find(row => row.role === "bot" && String(row.text ?? "").includes(word));
  expect(kept, "SETUP the kept reply repeats the words").toBeTruthy();
  expect(places(await direct(other, "room.before", ASK), word), "BEFORE the delete the other bot is handed it, as today").toContain("search");

  expect((await api("DELETE", `/api/bots/${writer.id}/tasks/${gone}`)).status).toBeLessThan(300);
  const sameRoom = await inRoom(room, other, "room.sameroom", ASK);
  expect.soft(places(sameRoom, word), "OTHER BOT, THE KEPT ROOM").toEqual([]);
  expect.soft(places(sameRoom, PLAIN), "UNRELATED REPLY of the same room stays").toContain("plain");
  expect.soft(places(await direct(other, "room.newchat", ASK), word), "OTHER BOT, A CHAT OF ITS OWN").toEqual([]);
  expect.soft(places(await inRoom(room, writer, "room.writer", ASK), word), "THE WRITER, IN THE ROOM").toEqual([]);
  expect.soft(places(await direct(writer, "room.own", ASK), word), "THE WRITER, ITS OWN CHAT").toEqual([]);

  const now = await messages(room.threadId);
  expect.soft(now.slice(0, shown.length), "OWNER SEES the room unchanged, with no note").toEqual(shown);
  expect.soft(await ownerFinds(word), "OWNER FINDS it").toContain(kept.id);
  const written = denyRows();
  await api("DELETE", `/api/bots/${writer.id}/tasks/${gone}`);
  await fixture.restart();
  await signIn();
  expect.soft(places(await direct(other, "room.restarted", ASK), word), "OTHER BOT after a restart").toEqual([]);
  expect.soft(denyRows(), "NOTHING LATER: a second delete and a restart write nothing").toBe(written);
}, 300_000);

it("KEPT DIRECT CHAT: the owner sees and finds the kept reply, and the writer is handed it neither in a room nor in its direct chats", async () => {
  const word = WORD.direct!, writer = await makeBot("Cedar"), other = await makeBot("Dogwood");
  const gone = await newChat(writer), kept = await newChat(writer);
  await direct(writer, "direct.teach", "TEACH [] I need a name for a small bakery stand.", gone);
  await direct(writer, "direct.keep", "KEEP [] Remind me of the stand name.", kept);
  expect((await messages(kept)).some(row => row.role === "bot" && String(row.text ?? "").includes(word)), "SETUP the kept reply repeats the words").toBe(true);
  const room = await makeRoom("Side desk", [writer, other]);
  expect((await api("DELETE", `/api/bots/${writer.id}/tasks/${gone}`)).status).toBeLessThan(300);
  expect.soft(places(await inRoom(room, writer, "direct.room", ASK), word), "THE WRITER, IN A ROOM").toEqual([]);
  expect.soft(places(await direct(writer, "direct.own", ASK), word), "THE WRITER, ITS OWN CHAT").toEqual([]);
  expect.soft(places(await direct(writer, "direct.kept", ASK, kept), word), "THE WRITER, THE KEPT CHAT").toEqual([]);
  expect.soft((await messages(kept)).some(row => row.role === "bot" && String(row.text ?? "").includes(word)), "OWNER SEES it").toBe(true);
  expect.soft(await ownerFinds(word), "OWNER FINDS it").toContain(kept);
}, 240_000);

it("WHOLE ROOM and WHOLE BOT: deleting either keeps its words in a kept reply from every other bot, as deleting one chat does", async () => {
  const roomWord = WORD.wholeroom!, botWord = WORD.wholebot!, writer = await makeBot("Gorse"), other = await makeBot("Hazel"), leaving = await makeBot("Ivy");
  const gone = await makeRoom("Old desk", [writer, other]), stays = await makeRoom("New desk", [writer, other, leaving]);
  await inRoom(gone, writer, "wholeroom.teach", "TEACH [] I need a name for a small bakery stand.");
  const kept = await newChat(writer);
  await direct(writer, "wholeroom.keep", "KEEP [] Remind me of the stand name.", kept);
  expect((await messages(kept)).some(row => row.role === "bot" && String(row.text ?? "").includes(roomWord)), "SETUP the kept reply repeats the room's words").toBe(true);
  expect((await api("DELETE", `/api/groups/${gone.id}`)).status).toBeLessThan(300);
  expect.soft(places(await direct(other, "wholeroom.after", ASK), roomWord), "OTHER BOT after the whole room went").toEqual([]);
  expect.soft(places(await direct(writer, "wholeroom.own", ASK), roomWord), "THE WRITER, ITS OWN CHAT").toEqual([]);
  expect.soft(await ownerFinds(roomWord), "OWNER FINDS it").toContain(kept);

  await direct(leaving, "wholebot.teach", "TEACH [] I need a name for a small bakery stand.");
  await inRoom(stays, leaving, "wholebot.keep", "KEEP [] Remind me of the stand name.");
  const shown = await messages(stays.threadId);
  expect(shown.some(row => row.role === "bot" && String(row.text ?? "").includes(botWord)), "SETUP the kept reply repeats the bot's words").toBe(true);
  expect((await api("DELETE", `/api/bots/${leaving.id}`)).status).toBeLessThan(300);
  expect.soft(places(await inRoom(stays, other, "wholebot.room", ASK), botWord), "OTHER BOT IN THE ROOM after the whole bot went").toEqual([]);
  expect.soft(places(await direct(other, "wholebot.after", ASK), botWord), "OTHER BOT after the whole bot went").toEqual([]);
  expect.soft((await messages(stays.threadId)).filter(row => String(row.text ?? "").includes(botWord)).length, "OWNER SEES it").toBeGreaterThan(0);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { for (const threadId of [kept, stays.threadId]) expect.soft(db.prepare("SELECT count(*) AS n FROM memory_deny_point WHERE thread_id=? AND reason='deleted-chat-reply'").get(threadId)!.n, "MARKED").not.toBe(0); } finally { db.close(); }
}, 300_000);

it("KEPT PROJECT: another member is not handed the kept reply by the project page, nor by the room's own lines once memory is off", async () => {
  const word = WORD.project!, writer = await makeBot("Elder"), other = await makeBot("Fir"), late = await makeBot("Larch");
  const room = await makeRoom("Stand project", [writer, other, late], { channelProject: { goal: "Open the weekend stand" } });
  await inRoom(room, writer, "project.plain", "PLAIN [] Which ledger colour today?");
  const gone = await newChat(writer);
  await direct(writer, "project.teach", "TEACH [] I need a name for a small bakery stand.", gone);
  await inRoom(room, writer, "project.keep", "KEEP [] Remind me of the stand name.");
  expect((await messages(room.threadId)).some(row => row.role === "bot" && String(row.text ?? "").includes(word)), "SETUP the kept reply repeats the words").toBe(true);
  expect((await api("DELETE", `/api/bots/${writer.id}/tasks/${gone}`)).status).toBeLessThan(300);
  const after = await inRoom(room, other, "project.after", ASK);
  expect(Object.keys(after.tools), "SETUP the project page was read").toContain("page");
  // a page that still held the reply is refused whole by the response gate (409) and ends the turn: the words stay in, the page is lost
  expect(after.tools.page!.status, "OTHER BOT, THE PROJECT: the page is answered without the reply").toBe(200);
  expect.soft(places(after, word), "OTHER BOT, THE PROJECT").toEqual([]);
  expect.soft(places(after, PLAIN), "UNRELATED REPLY stays on the page").toContain("page");
  expect((await api("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  const off = await inRoom(room, late, "project.off", ASK);
  expect.soft(places(off, PLAIN), "MEMORY OFF: the room's unrelated reply is replayed").toEqual(["prompt"]);
  expect.soft(places(off, word), "MEMORY OFF: the kept reply is not").toEqual([]);
}, 240_000);

it("READ WITH THE ROOM TOOL, no receipt: the kept replies a bot made from rooms it read stay out of every prompt of the bot when the rooms are deleted, and the owner's chat stays whole", async () => {
  const configure = async (mode: string) => expect((await api("POST", "/api/memory/action", { action: "configure", mode })).status).toBe(200);
  const word = WORD.page!, writer = await makeBot("Maple"), other = await makeBot("Oak"), gone: Room[] = [];
  // the unrelated reply comes first: one written once the bot has the rooms' words around may rest on them too, as on 1.0.25
  const kept = await newChat(writer); await direct(writer, "page.plain", "PLAIN [] Which ledger colour today?", kept);
  // the rooms' words are never captured, so no receipt can cite them: only the turn that read them carries them
  await configure("off");
  for (let n = 0; n < ROOMS; n++) { gone.push(await makeRoom(`Rented desk ${n}`, [writer, other])); await inRoom(gone[n]!, writer, `page.teach${n}`, "TEACH [] I need a name for a small bakery stand."); }
  await configure("active");
  const side = await makeRoom("Shared desk", [writer, other]), rooms = gone.map(room => `ROOM=${room.id}`).join(" ");
  for (let n = 0; n < REPLIES; n++) await direct(writer, `page.keep${n}`, `KEEP [] Remind me of the stand name. ${rooms}`, kept);
  const shown = await messages(kept);
  expect(shown.filter(row => row.role === "bot" && String(row.text ?? "").includes(word)).length, "SETUP the kept replies repeat the words").toBe(REPLIES);
  expect(places(await inRoom(side, writer, "page.before", ASK), word), "BEFORE the delete the writer is handed one in a shared room, as today").toContain("search");
  for (const room of gone) expect((await api("DELETE", `/api/groups/${room.id}`)).status).toBeLessThan(300);
  expect.soft(places(await inRoom(side, writer, "page.after", ASK), word), "THE WRITER, IN A ROOM").toEqual([]);
  expect.soft((await messages(kept)).slice(0, shown.length), "OWNER SEES the chat unchanged").toEqual(shown);
  await fixture.restart();
  await signIn();
  const own = await direct(writer, "page.own", ASK, kept);
  expect.soft(places(own, word), "THE WRITER, ITS KEPT CHAT").toEqual([]);
  expect.soft(places(own, PLAIN), "THE WRITER, ITS UNRELATED REPLY").toContain("prompt");
}, 300_000);
