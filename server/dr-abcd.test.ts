// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Booted rows A to D: what later turns are handed after a chat is deleted. Real server, the owner's routes, an engine stand-in. Synthetic text only.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const WORD: Record<string, string> = { a1: "PLOVER6604", a2: "QUILL7731", a3: "WREN7712", a4: "HERON8823", b1: "SWIFT9934", b2: "EGRET5521", d1: "DUNLIN3301", d2: "GODWIT4402", c1: "KNOTTE5503" };
const PLAIN = "MAGPIE9001", LATER = "FINCH9002";
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const signIn = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
type Handed = { tag: string; verb: string; thread: string; resumed: boolean; held: string; sent: any; looked: any; botId: string; prompt: string; tools: Record<string, { status: number; result: unknown }> };
const handed = (): Handed[] => {
  const file = join(fixture.info.dataDir, "handed.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const engine = `void (async () => {
    const env = turn.integrations?.memory?.env, prompt = [turn.system, JSON.stringify(turn.memoryContext ?? null), turn.text].join('\\n');
    const asked = [...String(turn.text ?? '').matchAll(/(TEACH|KEEP|PLAIN|ASK|SEND|CHECK) \\[([\\w.]+)\\]/g)], mine = String(turn.text).includes('TO=' + turn.integrations?.agents?.env?.MURAGE_BOT_ID) ? String(turn.text).match(/(KEEP) .(\\w+\.work)/) : null;
    const [, verb, tag] = mine ?? asked.at(-1) ?? [];
    const savedAt = name => savePath.join(process.env.MURAGE_DATA_DIR, name);
    const again = ['KEEP', 'SEND', 'CHECK'].includes(verb) && saveFs.existsSync(savedAt('done-' + tag)); if (tag) saveFs.writeFileSync(savedAt('done-' + tag), '');
    const resumedAs = input.environment.FAKE_LATE_PLAIN_SESSION === '1' && !turn.sessionReset && typeof turn.resumeCursor === 'string' ? turn.resumeCursor : undefined;
    const sid = input.environment.FAKE_LATE_PLAIN_SESSION === '1' ? resumedAs ?? ['plain-session', turnCounter, turn.threadId.slice(0, 8)].join('-') : undefined;
    const held = resumedAs && saveFs.existsSync(savedAt('sess-' + sid)) ? saveFs.readFileSync(savedAt('sess-' + sid), 'utf8') : '';
    const word = (${JSON.stringify(WORD)})[String(tag).split('.')[0]];
    const call = async (route, body) => { for (let i = 0; ; i++) {
      const response = await fetch(new URL(route, env.MURAGE_HARNESS_URL), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env) }, body: JSON.stringify(body) });
      const result = await response.json().catch(() => null);
      if (response.status !== 409 || i >= (String(tag).startsWith('c1.off') ? 1 : 80)) return { status: response.status, result };
      await new Promise(done => setTimeout(done, 250));
    } };
    const comms = turn.integrations?.agents?.env;
    const page = async (route, body) => { const response = await fetch(new URL(route, comms.MURAGE_HARNESS_URL), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', comms) }, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) }; };
    // a KEEP turn that names rooms reads each with the bot's own venue tool
    const seen = [prompt];
    if (verb === 'KEEP') for (const [, venueId] of String(turn.text).slice(String(turn.text).lastIndexOf('KEEP [')).matchAll(/ROOM=([\\w-]+)/g)) seen.push(JSON.stringify(await page('/api/internal/venue/read-messages', { venueId })));
    const seekFor = /^[bd]/.test(String(tag)) && verb === 'KEEP' && !again;
    let looked = null; if (seekFor && env) { looked = await call('/api/internal/memory/search', { query: 'bakery stand', limit: 10 }); seen.push(JSON.stringify(looked)); }
    const own = () => new URLSearchParams({ fromBotId: comms.MURAGE_BOT_ID, fromThreadId: turn.threadId, wait_ms: '0' });
    let sent = null;
    if (verb === 'SEND' && !again) sent = await page('/api/internal/delegate-bot', { fromBotId: comms.MURAGE_BOT_ID, fromThreadId: turn.threadId, toBotId: String(turn.text).match(/TO=([\\w-]+)/)[1], message: String(turn.text).match(/WORK<(.*?)>/)[1].replace('(', '[').replace(')', ']'), depth: 0 });
    if (verb === 'CHECK' && !again) { const response = await fetch(new URL('/api/internal/delegations/' + String(turn.text).match(/TASK=([\\w-]+)/)[1] + '?' + own(), comms.MURAGE_HARNESS_URL), { headers: { authorization: 'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', comms) } }); sent = { status: response.status, result: await response.json().catch(() => null) }; }
    const tools = verb !== 'ASK' || !env ? {} : { ...(comms?.MURAGE_PROJECT_ROLE ? { page: await page('/api/internal/project/read-messages', {}) } : {}), search: await call('/api/internal/memory/search', { query: 'bakery stand', limit: 10 }),
      plain: await call('/api/internal/memory/search', { query: 'ledger colour', limit: 10 }), thread: await call('/api/internal/memory/thread-search', { query: 'bakery stand' }) };
    const reply = verb === 'TEACH' ? 'For the bakery stand I would call it **' + word + '**.' : verb === 'PLAIN' ? (String(tag).endsWith('.later') ? 'The pen colour is ${LATER} today.' : 'The ledger colour is ${PLAIN} today.')
      : verb === 'KEEP' && !again ? (seen.join().includes(word) ? 'Earlier I picked ' + word + ' for the bakery stand.' : 'I do not know.') : 'noted';
    saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'handed.jsonl'), JSON.stringify({ tag: again ? tag + '.wake' : tag, verb, thread: turn.threadId, resumed: Boolean(resumedAs), held, sent, looked, botId: turn.integrations?.agents?.env?.MURAGE_BOT_ID, prompt, tools }) + '\\n');
    if (sid) saveFs.writeFileSync(savedAt('sess-' + sid), held + '\\n' + prompt + '\\n' + reply);
    if (verb === 'KEEP' && !again && String(turn.text).slice(String(turn.text).lastIndexOf('KEEP [')).includes('HOLDON')) { const until = Date.now() + 90000; while (!saveFs.existsSync(savedAt('gate-' + tag)) && Date.now() < until) await new Promise(done => setTimeout(done, 50)); saveFs.writeFileSync(savedAt('late-' + tag), String(active.has(turn.threadId))); }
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
    config.instances.kept = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_MEMORY_MCP: '1', FAKE_LATE_PLAIN_SESSION: '1' } };
    config.instances.late = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_MEMORY_MCP: '1' } };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  await signIn();
}, 180_000);
afterAll(async () => { await fixture?.close(); });

type Bot = { id: string; name: string };
type Room = { id: string; threadId: string };
const makeBot = async (name: string, instanceId = "late"): Promise<Bot> => {
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" } });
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
const ASK = "ASK [] What was the stand called?";
/** Where a turn was handed the word: its prompt, or a memory tool's answer. */
const places = (row: Handed, word: string) => {
  const bad = Object.entries(row.tools).filter(([, tool]) => tool.status !== 200).map(([name, tool]) => `${name}!${tool.status}`); if (bad.length) console.log("NOTE", row.tag, bad.join());
  const at = row.prompt.indexOf(word); if (at >= 0) console.log("SEEN", row.tag, JSON.stringify(row.prompt.slice(Math.max(0, at - 160), at + 60)));
  return [...row.held.includes(word) ? ["session"] : [], ...row.prompt.includes(word) ? ["prompt"] : [], ...Object.entries(row.tools).filter(([, tool]) => JSON.stringify(tool.result).includes(word)).map(([name]) => name)];
};


const ok = async (method: string, path: string, body?: unknown) => { const got = await api(method, path, body); expect(got.status, `${method} ${path} ${JSON.stringify(got.body).slice(0, 300)}`).toBeLessThan(300); return got.body; };
const KEEPER = "KEEP [] Remind me of the stand name.";
const teach = async (bot: Bot, tag: string, thread: string) => direct(bot, tag, "TEACH [] I need a name for a small bakery stand.", thread);
const drop = async (bot: Bot, thread: string) => { const at = Date.now(); await ok("DELETE", `/api/bots/${bot.id}/tasks/${thread}`); console.log("DELETED ms", Date.now() - at); };
const idle = () => expect.poll(busy, { timeout: 60_000, interval: 150 }).toBe(false);
/** A turn that has its prompt and waits; `release` lets it answer. */
const hold = async (path: string, body: Record<string, unknown>, tag: string) => { await ok("POST", path, body); await expect.poll(() => handed().some(row => row.tag === tag), { timeout: 45_000, interval: 100 }).toBe(true); return handed().find(row => row.tag === tag)!; };
const release = async (tag: string) => { writeFileSync(join(fixture.info.dataDir, `gate-${tag}`), ""); await expect.poll(() => existsSync(join(fixture.info.dataDir, `late-${tag}`)), { timeout: 20_000 }).toBe(true); await idle(); console.log("TURN STILL ACTIVE", tag, readFileSync(join(fixture.info.dataDir, `late-${tag}`), "utf8")); };
const marks = (threadId: string) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { const table = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_point','memory_deny_line') AND type='table'").get()!.name; return db.prepare(`SELECT reason,count(*) AS n FROM ${table} WHERE thread_id=? GROUP BY reason`).all(threadId); } finally { db.close(); } };
const written = async (threadId: string, word: string, what: string) => { const rows = (await messages(threadId)).filter(row => row.role === "bot" && String(row.text ?? "").includes(word)); console.log("WRITTEN", what, rows.length, JSON.stringify(marks(threadId))); expect(rows.length, `SETUP ${what}: the reply is in the chat`).toBeGreaterThan(0); };
const again = async () => { await fixture.restart(); await signIn(); await idle(); };
const addDesk = async (bot: Bot, room: Room, desk: string) => {
  await fixture.stop();
  const file = join(fixture.info.dataDir, "bots.json"), saved = JSON.parse(readFileSync(file, "utf8")), entry = (Array.isArray(saved) ? saved : saved.bots).find((one: any) => one.id === bot.id);
  entry.tasks = [...entry.tasks, { ...structuredClone(entry.tasks[0]), threadId: desk, title: "Stand work", createdAt: 1, resumeCursors: {}, channelProjectDesk: { groupId: room.id } }];
  writeFileSync(file, JSON.stringify(saved));
  await fixture.restart(); await signIn();
};

for (const n of [1, 4]) it(`A${n} room${n === 4 ? " with a project" : ""}`, async () => {
  const t = `a${n}`, word = WORD[t]!, writer = await makeBot(`Alder${n}`, "kept"), other = await makeBot(`Birch${n}`), room = await makeRoom(`Desk ${t}`, [writer, other], n === 4 ? { channelProject: { goal: "Open the weekend stand" } } : {});
  await inRoom(room, writer, `${t}.plain`, "PLAIN [] Which ledger colour today?");
  const gone = await newChat(writer); await teach(writer, `${t}.teach`, gone);
  const row = await hold(`/api/groups/${room.id}/messages`, { text: `@${writer.name} KEEP [${t}.late] HOLDON Remind me of the stand name.` }, `${t}.late`);
  expect(row.prompt.includes(word), "SETUP state reached").toBe(true);
  await drop(writer, gone); await release(`${t}.late`); await written(room.threadId, word, t);
  const same = await inRoom(room, other, `${t}.same`, ASK);
  expect.soft(places(same, word), "OTHER BOT, THE ROOM").toEqual([]);
  expect.soft(places(same, PLAIN).length, "CONTROL unrelated reply").toBeGreaterThan(0);
  expect.soft(places(await direct(other, `${t}.own`, ASK), word), "OTHER BOT, ITS OWN CHAT").toEqual([]);
  expect.soft(places(await inRoom(room, writer, `${t}.writer`, ASK), word), "THE WRITER, IN THE ROOM").toEqual([]);
  await again();
  expect.soft(places(await inRoom(room, other, `${t}.same2`, ASK), word), "AFTER A RESTART, OTHER BOT, THE ROOM").toEqual([]);
  expect.soft(places(await direct(other, `${t}.own2`, ASK), word), "AFTER A RESTART, OTHER BOT, ITS OWN CHAT").toEqual([]);
}, 300_000);

it("A2 direct chat", async () => {
  const word = WORD.a2!, writer = await makeBot("Cedar"), other = await makeBot("Dogwood"), room = await makeRoom("Desk a2", [writer, other]);
  const gone = await newChat(writer), kept = await newChat(writer); await teach(writer, "a2.teach", gone);
  const row = await hold(`/api/bots/${writer.id}/messages`, { threadId: kept, text: "KEEP [a2.late] HOLDON Remind me of the stand name." }, "a2.late");
  expect(row.prompt.includes(word), "SETUP state reached").toBe(true);
  await drop(writer, gone); await release("a2.late"); await written(kept, word, "a2");
  expect.soft(places(await direct(other, "a2.own", ASK), word), "OTHER BOT, ITS OWN CHAT").toEqual([]);
  expect.soft(places(await inRoom(room, writer, "a2.room", ASK), word), "THE WRITER, IN A ROOM").toEqual([]);
  await again();
  expect.soft(places(await direct(other, "a2.own2", ASK), word), "AFTER A RESTART, OTHER BOT, ITS OWN CHAT").toEqual([]);
}, 300_000);

it("A3 project desk", async () => {
  const word = WORD.a3!, writer = await makeBot("Elder"), other = await makeBot("Fir"), room = await makeRoom("Desk a3", [writer, other], { channelProject: { goal: "Open the weekend stand" } });
  await addDesk(writer, room, "desk-a3");
  await direct(writer, "a3.plain", "PLAIN [] Which ledger colour today?", "desk-a3");
  const gone = await newChat(writer); await teach(writer, "a3.teach", gone);
  await direct(writer, "a3.later", "PLAIN [] Which pen colour today?", "desk-a3");
  const row = await hold(`/api/bots/${writer.id}/messages`, { threadId: "desk-a3", text: "KEEP [a3.late] HOLDON Remind me of the stand name." }, "a3.late");
  expect(row.prompt.includes(word), "SETUP state reached").toBe(true);
  await drop(writer, gone); await release("a3.late"); await written("desk-a3", word, "a3");
  const next = await direct(writer, "a3.next", ASK, "desk-a3");
  // as 1.0.25: an unrelated reply from before the bot was given the words stays; one written after it is not handed on, the owner still sees it
  expect.soft(places(next, PLAIN), "CONTROL unrelated reply").toContain("prompt");
  expect.soft(places(next, LATER), "CONTROL later unrelated reply").not.toContain("prompt");
  expect.soft((await messages("desk-a3")).some(row => String(row.text ?? "").includes(LATER)), "THE OWNER SEES the later unrelated reply").toBe(true);
  expect.soft(places(next, word), "THE DESK, next turn").toEqual([]);
  expect.soft(places(await direct(other, "a3.own", ASK), word), "OTHER BOT, ITS OWN CHAT").toEqual([]);
  await again();
  expect.soft(places(await direct(writer, "a3.next2", ASK, "desk-a3"), word), "AFTER A RESTART, THE DESK").toEqual([]);
}, 300_000);

for (const [t, how, engine] of [["b1", "", "late"], ["d1", "", "kept"], ["b2", "HOLDON ", "late"]] as const) it(`BD ${t} hand-off, ${how ? "during" : "after"}, ${engine}`, async () => {
  const word = WORD[t]!, asker = await makeBot(`Gorse${t}`, engine), worker = await makeBot(`Hazel${t}`), room = await makeRoom(`Desk ${t}`, [asker, worker]);
  const gone = await newChat(worker), chat = await newChat(asker); await teach(worker, `${t}.teach`, gone); const side = await newChat(worker);
  await direct(asker, `${t}.plain`, "PLAIN [] Which ledger colour today?", chat);
  await ok("POST", `/api/bots/${asker.id}/messages`, { threadId: chat, text: `SEND [${t}.send] TO=${worker.id} WORK<KEEP (${t}.work) ${how}Remind me of the stand name.>` });
  await expect.poll(() => handed().some(row => row.tag === `${t}.work`), { timeout: 60_000, interval: 150, message: `SETUP worker ran; sent ${JSON.stringify(handed().find(row => row.tag === `${t}.send`)?.sent)}` }).toBe(true);
  const sent = handed().find(row => row.tag === `${t}.send`)!.sent, work = handed().find(row => row.tag === `${t}.work`)!;
  expect(work.thread, "SETUP the worker answered in a chat that stays").not.toBe(gone); console.log("SENT", side === work.thread, JSON.stringify(sent).slice(0, 300), "WORKER PROMPT", work.prompt.includes(word), "SEARCH", JSON.stringify(work.looked).includes(word));
  expect(work.prompt.includes(word) || JSON.stringify(work.looked).includes(word), "SETUP state reached").toBe(true);
  const task = sent.result.taskId as string, check = async (tag: string) => { const row = await direct(asker, tag, `CHECK [] TASK=${task}`, chat); console.log("CHECK", tag, JSON.stringify(row.sent).slice(0, 400)); return row; };
  if (how) { await drop(worker, gone); await release(`${t}.work`); }
  await expect.poll(async () => (await messages(chat)).some(row => String(row.text ?? "").includes(word)), { timeout: 45_000, interval: 200 }).toBe(true).catch(() => console.log("no relayed line in the asker's chat"));
  await idle();
  console.log("ASKER CHAT", JSON.stringify((await messages(chat)).map(row => [row.role, row.kind, Boolean(row.copyOf), String(row.text ?? "").slice(0, 90)])), JSON.stringify(marks(chat)), "WORKER", JSON.stringify(marks(work.thread)));
  if (!how) {
    const before = await check(`${t}.before`); expect(JSON.stringify(before.sent).includes(word), "SETUP state reached").toBe(true);
    await drop(worker, gone);
  }
  console.log("MARKS AFTER", JSON.stringify(marks(chat)), "WORKER", JSON.stringify(marks(work.thread)));
  const after = await check(`${t}.after`);
  expect.soft(JSON.stringify(after.sent).includes(word), "B same hand-off asked again").toBe(false);
  expect.soft(places(after, PLAIN).length, "CONTROL unrelated reply").toBeGreaterThan(0);
  expect.soft(places(after, word), "D THE ASKER'S OWN CHAT, next turn").toEqual([]);
  expect.soft(places(await direct(asker, `${t}.fresh`, ASK), word), "D THE ASKER, A NEW CHAT").toEqual([]);
  expect.soft(places(await inRoom(room, asker, `${t}.room`, ASK), word), "D THE ASKER, IN A ROOM").toEqual([]);
  await again();
  const last = await check(`${t}.again`);
  expect.soft(JSON.stringify(last.sent).includes(word), "B same hand-off after a restart").toBe(false);
  expect.soft(places(last, word), "D AFTER A RESTART, THE ASKER'S OWN CHAT").toEqual([]);
}, 300_000);

it("C project desk, memory off", async () => {
  const word = WORD.c1!, writer = await makeBot("Larch"), other = await makeBot("Maple"), room = await makeRoom("Desk c1", [writer, other], { channelProject: { goal: "Open the weekend stand" } });
  await addDesk(writer, room, "desk-c1");
  await direct(writer, "c1.plain", "PLAIN [] Which ledger colour today?", "desk-c1");
  const gone = await newChat(writer); await teach(writer, "c1.teach", gone);
  await direct(writer, "c1.later", "PLAIN [] Which pen colour today?", "desk-c1");
  await direct(writer, "c1.keep", KEEPER, "desk-c1"); await written("desk-c1", word, "c1");
  expect(places(await direct(writer, "c1.before", ASK, "desk-c1"), word), "SETUP state reached").toContain("prompt");
  await drop(writer, gone);
  const on = await direct(writer, "c1.on", ASK, "desk-c1");
  // as 1.0.25: an unrelated reply from before the bot was given the words stays; one written after it is not handed on, the owner still sees it
  expect.soft(places(on, PLAIN), "CONTROL memory on, unrelated reply").toContain("prompt");
  expect.soft(places(on, LATER), "CONTROL memory on, later unrelated reply").not.toContain("prompt");
  expect.soft((await messages("desk-c1")).some(row => String(row.text ?? "").includes(LATER)), "THE OWNER SEES the later unrelated reply").toBe(true);
  expect.soft(places(on, word), "MEMORY ON, THE DESK").toEqual([]);
  await ok("POST", "/api/memory/action", { action: "configure", mode: "off" });
  const off = await direct(writer, "c1.off", ASK, "desk-c1");
  expect.soft(places(off, PLAIN), "CONTROL memory off, unrelated reply").toContain("prompt");
  expect.soft(places(off, LATER), "CONTROL memory off, later unrelated reply").not.toContain("prompt");
  expect.soft(places(off, word), "C MEMORY OFF, THE DESK, fresh session").toEqual([]);
  await again();
  expect.soft(places(await direct(writer, "c1.off2", ASK, "desk-c1"), word), "C MEMORY OFF, THE DESK, after a restart").toEqual([]);
}, 300_000);
