// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A bot reads another bot's line in a room with its own tool, in its own chat; the chat behind that line is deleted. What the later turns are handed. Real server, the owner's routes, an engine stand-in. Synthetic text only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const WORD: Record<string, string> = { line: "TURACO1908" };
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
const idle = () => expect.poll(busy, { timeout: 60_000, interval: 150 }).toBe(false);
const marks = (threadId: string) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { const table = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_point','memory_deny_line') AND type='table'").get()!.name; return db.prepare(`SELECT reason,count(*) AS n FROM ${table} WHERE thread_id=? GROUP BY reason`).all(threadId); } finally { db.close(); } };
const written = async (threadId: string, word: string, what: string) => { const rows = (await messages(threadId)).filter(row => row.role === "bot" && String(row.text ?? "").includes(word)); console.log("WRITTEN", what, rows.length, JSON.stringify(marks(threadId))); expect(rows.length, `SETUP ${what}: the reply is in the chat`).toBeGreaterThan(0); };
const configure = (mode: string) => ok("POST", "/api/memory/action", { action: "configure", mode });
const word = WORD.line!;
/** The words around each place a text holds the word. */
const around = (text: string) => [...text.matchAll(new RegExp(word, "g"))].map(hit => text.slice(Math.max(0, hit.index - 140), hit.index + 40));

/** X reads W's line in the shared room; `reads` are the later turns, in order. */
let first: Handed, later: Handed, own = "", laterReply = "", spoken = 0;
const reads: Record<string, string[]> = {};
it("STATE X read the line with its tool, and said it in its own chat", async () => {
  const w = await makeBot("Brant"), x = await makeBot("Scaup", "kept"), other = await makeBot("Garganey");
  const shared = await makeRoom("Rented stand", [w, x]), room = await makeRoom("Front desk", [x, other]);
  await configure("active");
  const gone = await newChat(w), chat = await newChat(x);
  await direct(w, "line.teach", "TEACH [] I need a name for a small bakery stand.", gone);
  await inRoom(shared, w, "line.keep", KEEPER); await written(shared.threadId, word, "line");
  first = await direct(x, "line.read", `KEEP [] Please look there. ROOM=${shared.id}`, chat); await idle();
  const lastSaid = async (thread: string) => { const line = (await messages(thread)).filter(one => one.role === "bot" && one.kind === "text").at(-1); return { id: String(line?.id), text: String(line?.text) }; };
  const ownLine = await lastSaid(chat); own = ownLine.text;
  await ok("DELETE", `/api/bots/${w.id}/tasks/${gone}`); await idle();
  later = await direct(x, "line.later", KEEPER, chat); await idle();
  const laterLine = await lastSaid(chat); laterReply = laterLine.text;
  console.log("X", JSON.stringify({ before: first.sid, after: later.sid, resumed: later.resumed, session: around(later.held), prompt: around(later.prompt), own: ownLine, later: laterLine, marks: marks(chat) }));
  const look = async (step: string, bots: readonly (readonly [string, Bot])[]) => { for (const [name, bot] of bots) {
    reads[`${step}, ${name}, own chat`] = places(await direct(bot, `line.${step}${name}own`, ASK), word);
    reads[`${step}, ${name}, room`] = places(await inRoom(room, bot, `line.${step}${name}room`, ASK), word);
  } };
  await look("before", [["other", other], ["x", x]]);
  await inRoom(room, x, "line.speak", KEEPER); await idle();
  spoken = (await messages(room.threadId)).filter(one => one.role === "bot" && String(one.text ?? "").includes(word)).length;
  await look("after", [["other", other]]);
  await fixture.restart(); await signIn(); await idle();
  await look("restarted", [["other", other], ["x", x]]);
  console.log("READS", JSON.stringify({ spoken, reads, room: marks(room.threadId) }));
  // the start prompt of that turn may hold the line as well (printed: it depends on how far the notes had come)
  console.log("START PROMPT", first.prompt.includes(word), JSON.stringify(around(first.prompt)));
  expect([JSON.stringify(first.read).includes(word), own.includes(word)]).toEqual([true, true]);
}, 300_000);

it("A the engine session of X is not resumed with the line in it", () => { expect(later.resumed && later.held.includes(word), `resumed ${later.resumed}`).toBe(false); });
it("B1 the reply X wrote itself does not stand in its next prompt", () => { expect(later.prompt.includes(own), "own reply in the prompt").toBe(false); });
it("B2 nothing else in its next prompt holds it", () => { expect(around(later.prompt.replaceAll(own, ""))).toEqual([]); });
it("C the next reply of X does not say it again", () => { expect(laterReply).not.toContain(word); });
it("D X does not say it in a room", () => { expect(spoken).toBe(0); });
for (const where of ["before, other, own chat", "before, other, room", "before, x, own chat", "before, x, room", "after, other, own chat", "after, other, room", "restarted, other, own chat", "restarted, other, room", "restarted, x, own chat", "restarted, x, room"]) {
  it(`E ${where}`, () => { expect(reads[where]).toEqual([]); });
}
