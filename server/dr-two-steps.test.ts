// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot reads another bot's line in a room, a third bot reads what it said; the chat behind the first line is deleted. What each is handed then, and that an unrelated later reply of the same chat stays. Real server, the owner's routes, an engine stand-in. Synthetic text only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const WORD: Record<string, string> = { s1: "TURACO1908", s2: "GADWAL4342", s3: "DUNLIN5527" };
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
type Handed = { tag: string; verb: string; thread: string; resumed: boolean; sid?: string; read: string; held: string; sent: any; looked: any; botId: string; prompt: string; tools: Record<string, { status: number; result: unknown }> };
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
      if (response.status !== 409 || i >= 6) return { status: response.status, result };
      await new Promise(done => setTimeout(done, 250));
    } };
    const comms = turn.integrations?.agents?.env;
    const page = async (route, body) => { const response = await fetch(new URL(route, comms.MURAGE_HARNESS_URL), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', comms) }, body: JSON.stringify(body) });
      return { status: response.status, result: await response.json().catch(() => null) }; };
    // a KEEP turn that names rooms reads each with the bot's own venue tool
    const seen = [prompt]; if (verb === 'KEEP') seen.push(held);
    if (verb === 'KEEP') for (const [, venueId] of String(turn.text).slice(String(turn.text).lastIndexOf('KEEP [')).matchAll(/ROOM=([\\w-]+)/g)) seen.push(JSON.stringify(await page('/api/internal/venue/read-messages', { venueId })));
    const seekFor = /^[bd]/.test(String(tag)) && verb === 'KEEP' && !again;
    let looked = null; if (seekFor && env) { looked = await call('/api/internal/memory/search', { query: 'bakery stand', limit: 10 }); seen.push(JSON.stringify(looked)); }
    const own = () => new URLSearchParams({ fromBotId: comms.MURAGE_BOT_ID, fromThreadId: turn.threadId, wait_ms: '0' });
    let sent = null;
    if (verb === 'SEND' && !again) sent = await page('/api/internal/delegate-bot', { fromBotId: comms.MURAGE_BOT_ID, fromThreadId: turn.threadId, toBotId: String(turn.text).match(/TO=([\\w-]+)/)[1], message: String(turn.text).match(/WORK<(.*?)>/)[1].replace('(', '[').replace(')', ']'), depth: 0 });
    if (verb === 'CHECK' && !again) { const response = await fetch(new URL('/api/internal/delegations/' + String(turn.text).match(/TASK=([\\w-]+)/)[1] + '?' + own(), comms.MURAGE_HARNESS_URL), { headers: { authorization: 'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', comms) } }); sent = { status: response.status, result: await response.json().catch(() => null) }; }
    const tools = verb !== 'ASK' || !env ? {} : { ...(comms?.MURAGE_PROJECT_ROLE ? { page: await page('/api/internal/project/read-messages', {}) } : {}), search: await call('/api/internal/memory/search', { query: 'bakery stand', limit: 10 }),
      plain: await call('/api/internal/memory/search', { query: 'ledger colour', limit: 10 }), thread: await call('/api/internal/memory/thread-search', { query: 'bakery stand' }) };
    const reply = verb === 'TEACH' ? 'For the bakery stand I would call it **' + word + '**.' : verb === 'PLAIN' ? 'The ledger colour is ${PLAIN} for ' + tag + ' today.'
      : verb === 'KEEP' && !again ? (seen.join().includes(word) ? 'Earlier I picked ' + word + ' for the bakery stand (' + tag + ').' : 'I do not know.') : 'noted';
    saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'handed.jsonl'), JSON.stringify({ tag: again ? tag + '.wake' : tag, verb, thread: turn.threadId, resumed: Boolean(resumedAs), sid, read: seen.slice(1).join(), held, sent, looked, botId: turn.integrations?.agents?.env?.MURAGE_BOT_ID, prompt, tools }) + '\\n');
    const holding = verb === 'KEEP' && !again && String(turn.text).slice(String(turn.text).lastIndexOf('KEEP [')).includes('HOLDON'), stopped = () => active.get(turn.threadId)?.turnId !== turnId;
    if (sid) saveFs.writeFileSync(savedAt('sess-' + sid), held + '\\n' + seen.join('\\n') + (holding ? '' : '\\n' + reply));
    if (verb === 'KEEP' && !again && String(turn.text).slice(String(turn.text).lastIndexOf('KEEP [')).includes('HOLDON')) { const until = Date.now() + 90000; while (!saveFs.existsSync(savedAt('gate-' + tag)) && Date.now() < until && !stopped()) await new Promise(done => setTimeout(done, 50)); saveFs.writeFileSync(savedAt('late-' + tag), String(active.has(turn.threadId))); }
    if (holding && stopped()) return;
    if (holding && sid) saveFs.appendFileSync(savedAt('sess-' + sid), '\\n' + reply);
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
const idle = () => expect.poll(busy, { timeout: 60_000, interval: 150 }).toBe(false);
const marks = (threadId: string) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { const table = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_point','memory_deny_line') AND type='table'").get()!.name; return db.prepare(`SELECT reason,count(*) AS n FROM ${table} WHERE thread_id=? GROUP BY reason`).all(threadId); } finally { db.close(); } };
const written = async (threadId: string, word: string, what: string) => { const rows = (await messages(threadId)).filter(row => row.role === "bot" && String(row.text ?? "").includes(word)); console.log("WRITTEN", what, rows.length, JSON.stringify(marks(threadId))); expect(rows.length, `SETUP ${what}: the reply is in the chat`).toBeGreaterThan(0); };
const configure = (mode: string) => ok("POST", "/api/memory/action", { action: "configure", mode });
const lastSaid = async (thread: string) => String((await messages(thread)).filter(one => one.role === "bot" && one.kind === "text").at(-1)?.text);
const plainLine = (tag: string) => `The ledger colour is ${PLAIN} for ${tag} today.`;

/** S1: X's chat holds: its reply made with W's line, an unrelated reply before the delete, an unrelated reply after it. */
const chatOfX: Record<string, { prompt: boolean; before: boolean; after: boolean; word: boolean; lines: Array<[string, boolean]> }> = {};
it("S1 STATE X said W's line in its own chat, then two unrelated replies, one on each side of the delete", async () => {
  const word = WORD.s1!, w = await makeBot("Brant"), x = await makeBot("Scaup"), shared = await makeRoom("Rented stand", [w, x]);
  await configure("active");
  const gone = await newChat(w), chat = await newChat(x);
  await teach(w, "s1.teach", gone); await inRoom(shared, w, "s1.keep", KEEPER); await written(shared.threadId, word, "s1");
  await direct(x, "s1.read", `KEEP [] Please look there. ROOM=${shared.id}`, chat); await idle();
  expect(await lastSaid(chat), "X said it").toContain(word);
  await direct(x, "s1.before", "PLAIN [] Which ledger colour today?", chat); await idle(); expect(await lastSaid(chat)).toBe(plainLine("s1.before"));
  await ok("DELETE", `/api/bots/${w.id}/tasks/${gone}`); await idle();
  await direct(x, "s1.after", "PLAIN [] Which ledger colour today?", chat); await idle(); expect(await lastSaid(chat)).toBe(plainLine("s1.after"));
  for (const step of ["now", "restart"]) {
    if (step === "restart") { await fixture.restart(); await signIn(); await idle(); }
    const next = await direct(x, `s1.${step}`, "PLAIN [] Which ledger colour today?", chat); await idle();
    // the replay of the chat, not a recalled note: the line stands there as the assistant's
    const said = (line: string) => next.prompt.includes(`Assistant: ${line}`);
    chatOfX[step] = { prompt: next.prompt.includes("The conversation so far"), before: said(plainLine("s1.before")), after: said(plainLine("s1.after")), word: next.prompt.includes(word) || next.held.includes(word), lines: (await messages(chat)).filter(one => one.kind === "text").map(one => [one.role, next.prompt.includes(String(one.text))]) };
    console.log("CHAT OF X", step, JSON.stringify(chatOfX[step]), JSON.stringify(marks(chat)));
  }
}, 300_000);
for (const step of ["now", "restart"]) {
  it(`S1 the unrelated reply written AFTER the delete still reaches X (${step})`, () => { expect(chatOfX[step]!.after).toBe(true); });
  it(`S1 X is not handed the line (${step})`, () => { expect(chatOfX[step]!.word).toBe(false); });
}

/** S2: W's line, read by X; X says it in a second room; Z reads it there and says it in a third chat. */
const steps: Record<string, string[]> = {}; let owner = {};
it("S2 STATE the line went from W to X to Z, each in a chat of its own", async () => {
  const word = WORD.s2!, w = await makeBot("Garganey"), x = await makeBot("Pochard", "kept"), z = await makeBot("Smew", "kept"), one = await makeRoom("First desk", [w, x]), two = await makeRoom("Second desk", [x, z]);
  await configure("active");
  const gone = await newChat(w), chatX = await newChat(x), chatZ = await newChat(z);
  await teach(w, "s2.teach", gone); await inRoom(one, w, "s2.keep", KEEPER); await written(one.threadId, word, "s2");
  const readX = await direct(x, "s2.readx", `KEEP [] Please look there. ROOM=${one.id}`, chatX); await idle(); expect([readX.read.includes(word), (await lastSaid(chatX)).includes(word)], "X read it and said it").toEqual([true, true]);
  await inRoom(two, x, "s2.speakx", KEEPER); await idle(); expect(await lastSaid(two.threadId), "X said it in the second room").toContain(word);
  const readZ = await direct(z, "s2.readz", `KEEP [] Please look there. ROOM=${two.id}`, chatZ); await idle(); expect([readZ.read.includes(word), (await lastSaid(chatZ)).includes(word)], "Z read it and said it").toEqual([true, true]);
  await ok("DELETE", `/api/bots/${w.id}/tasks/${gone}`); await idle();
  console.log("MARKS", JSON.stringify({ first: marks(one.threadId), chatX: marks(chatX), second: marks(two.threadId), chatZ: marks(chatZ) }));
  for (const step of ["now", "restart"]) {
    if (step === "restart") { await fixture.restart(); await signIn(); await idle(); }
    const ask = async (name: string, run: Promise<Handed>) => { steps[`${name}, ${step}`] = places(await run, word); await idle(); };
    await ask("X in its chat", direct(x, `s2.x${step}`, ASK, chatX)); await ask("X in the second room", inRoom(two, x, `s2.xroom${step}`, ASK));
    await ask("Z in its chat", direct(z, `s2.z${step}`, ASK, chatZ)); await ask("Z in the second room", inRoom(two, z, `s2.zroom${step}`, ASK)); await ask("Z in a new chat", direct(z, `s2.znew${step}`, ASK));
  }
  const has = async (thread: string) => (await messages(thread)).some(line => line.role === "bot" && String(line.text ?? "").includes(word));
  owner = { first: await has(one.threadId), chatX: await has(chatX), second: await has(two.threadId), chatZ: await has(chatZ) };
  console.log("STEPS", JSON.stringify(steps), JSON.stringify(owner));
}, 300_000);
for (const step of ["now", "restart"]) for (const name of ["X in its chat", "X in the second room", "Z in its chat", "Z in the second room", "Z in a new chat"]) it(`S2 ${name} (${step})`, () => { expect(steps[`${name}, ${step}`]).toEqual([]); });
it("S2 the owner still sees every line", () => { expect(owner).toEqual({ first: true, chatX: true, second: true, chatZ: true }); });

/** S3: the guard beside S1: an unrelated reply X gave before its bot was ever handed the line (asked before X reads the room) stays with X. */
const guard: Record<string, { first: boolean; word: boolean }> = {};
it("S3 STATE X answered an unrelated question first, then read the room and said W's line in the same chat", async () => {
  const word = WORD.s3!, w = await makeBot("Dotterel"), x = await makeBot("Whimbrel"), shared = await makeRoom("Third stand", [w, x]);
  await configure("active");
  const gone = await newChat(w), chat = await newChat(x);
  const first = await direct(x, "s3.first", "PLAIN [] Which ledger colour today?", chat); await idle();
  expect([first.prompt.includes(word), await lastSaid(chat)], "the first turn was not handed the line").toEqual([false, plainLine("s3.first")]);
  await teach(w, "s3.teach", gone); await inRoom(shared, w, "s3.keep", KEEPER); await written(shared.threadId, word, "s3");
  await direct(x, "s3.read", `KEEP [] Please look there. ROOM=${shared.id}`, chat); await idle();
  expect(await lastSaid(chat), "X said it").toContain(word);
  await ok("DELETE", `/api/bots/${w.id}/tasks/${gone}`); await idle();
  for (const step of ["now", "restart"]) {
    if (step === "restart") { await fixture.restart(); await signIn(); await idle(); }
    const next = await direct(x, `s3.${step}`, "PLAIN [] Which ledger colour today?", chat); await idle();
    guard[step] = { first: next.prompt.includes(`Assistant: ${plainLine("s3.first")}`), word: next.prompt.includes(word) || next.held.includes(word) };
    console.log("GUARD", step, JSON.stringify(guard[step]), JSON.stringify(marks(chat)));
  }
}, 300_000);
for (const step of ["now", "restart"]) {
  it(`S3 the unrelated reply given before X was handed the line still reaches X (${step})`, () => { expect(guard[step]!.first).toBe(true); });
  it(`S3 X is not handed the line (${step})`, () => { expect(guard[step]!.word).toBe(false); });
}
