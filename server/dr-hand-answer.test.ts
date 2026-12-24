// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A task one bot hands another, after a chat is deleted: what the taker's next turns are handed, and whether its finished answer is. Real server, the owner's routes, an engine stand-in. Synthetic text only.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const WORD: Record<string, string> = { qc: "DUNLIN5527", f1: "POCHRD5453", f3: "EIDERR6564", fc: "GARGAN8786" };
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
type Handed = { tag: string; verb: string; thread: string; resumed: boolean; sid?: string; held: string; sent: any; looked: any; botId: string; prompt: string; tools: Record<string, { status: number; result: unknown }> };
const handed = (): Handed[] => {
  const file = join(fixture.info.dataDir, "handed.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const engine = `void (async () => {
    const env = turn.integrations?.memory?.env, prompt = [turn.system, JSON.stringify(turn.memoryContext ?? null), turn.text].join('\\n');
    const asked = [...String(turn.text ?? '').matchAll(/(TEACH|KEEP|PLAIN|ASK|SEND|CHECK|NOTE) \\[([\\w.]+)\\]/g)], mine = String(turn.text).includes('TO=' + turn.integrations?.agents?.env?.MURAGE_BOT_ID) ? String(turn.text).match(/(KEEP|NOTE) .(\\w+\.work)/) : null;
    const step = [...String(turn.text ?? '').matchAll(/(PLAIN) \\[([qf]\\w[.][wa](?:now|restart))\\]/g)].at(-1); const last = step ?? asked.at(-1); const [, verb, tag] = (['PLAIN', 'ASK'].includes(last?.[1]) ? last : mine ?? last) ?? [];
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
    const seen = [prompt];
    if (verb === 'KEEP') for (const [, venueId] of String(turn.text).slice(String(turn.text).lastIndexOf('KEEP [')).matchAll(/ROOM=([\\w-]+)/g)) seen.push(JSON.stringify(await page('/api/internal/venue/read-messages', { venueId })));
    const seekFor = /^[bd]/.test(String(tag)) && verb === 'KEEP' && !again;
    let looked = null; if (seekFor && env) { looked = await call('/api/internal/memory/search', { query: 'bakery stand', limit: 10 }); seen.push(JSON.stringify(looked)); }
    const own = () => new URLSearchParams({ fromBotId: comms.MURAGE_BOT_ID, fromThreadId: turn.threadId, wait_ms: '0' });
    let sent = null;
    if (verb === 'SEND' && !again) sent = await page('/api/internal/delegate-bot', { fromBotId: comms.MURAGE_BOT_ID, fromThreadId: turn.threadId, toBotId: String(turn.text).match(/TO=([\\w-]+)/)[1], message: String(turn.text).match(/WORK<(.*?)>/)[1].replace('(', '[').replace(')', ']').replace('STANDNAME', seen.join().includes(word) ? word : 'nothing'), depth: 0 });
    if (verb === 'CHECK' && !again) { const response = await fetch(new URL('/api/internal/delegations/' + String(turn.text).match(/TASK=([\\w-]+)/)[1] + '?' + own(), comms.MURAGE_HARNESS_URL), { headers: { authorization: 'Bearer ' + saveSecret('MURAGE_COMMS_TOKEN', comms) } }); sent = { status: response.status, result: await response.json().catch(() => null) }; }
    const tools = verb !== 'ASK' || !env ? {} : { ...(comms?.MURAGE_PROJECT_ROLE ? { page: await page('/api/internal/project/read-messages', {}) } : {}), search: await call('/api/internal/memory/search', { query: 'bakery stand', limit: 10 }),
      plain: await call('/api/internal/memory/search', { query: 'ledger colour', limit: 10 }), thread: await call('/api/internal/memory/thread-search', { query: 'bakery stand' }) };
    const reply = verb === 'TEACH' ? 'For the bakery stand I would call it **' + word + '**.' : verb === 'PLAIN' ? 'The ledger colour is ${PLAIN} for ' + tag + ' today.'
      : verb === 'KEEP' && !again ? (seen.join().includes(word) ? 'Earlier I picked ' + word + ' for the bakery stand.' : 'I do not know.') : 'noted';
    saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'handed.jsonl'), JSON.stringify({ tag: again ? tag + '.wake' : tag, verb, thread: turn.threadId, resumed: Boolean(resumedAs), sid, held, sent, looked, botId: turn.integrations?.agents?.env?.MURAGE_BOT_ID, prompt, tools }) + '\\n');
    const holding = verb === 'KEEP' && !again && String(turn.text).slice(String(turn.text).lastIndexOf('KEEP [')).includes('HOLDON'), stopped = () => active.get(turn.threadId)?.turnId !== turnId;
    if (sid) saveFs.writeFileSync(savedAt('sess-' + sid), held + '\\n' + prompt + (holding ? '' : '\\n' + reply));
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
      return { format: 'module-typescript', shortCircuit: true, source: source.replace('agentsMcp: true, browserMcp: true', () => "agentsMcp: input.environment.FAKE_LATE_BARE !== '1', browserMcp: input.environment.FAKE_LATE_BARE !== '1'").replaceAll(${JSON.stringify(anchor)}, () => ${JSON.stringify(engine)}) };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL("./testing/fake-late-terminal-driver.ts", import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.kept = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_MEMORY_MCP: '1', FAKE_LATE_PLAIN_SESSION: '1' } };
    config.instances.bare = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_MEMORY_MCP: '1', FAKE_LATE_BARE: '1' } };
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
  expect(row.botId ?? bot.id, `SETUP ${tag} ran as ${bot.name}`).toBe(bot.id);
  return row;
};
const direct = async (bot: Bot, tag: string, text: string, threadId?: string) => turn(`/api/bots/${bot.id}/messages`, { threadId: threadId ?? await newChat(bot), text: `${text.replace("[]", `[${tag}]`)}` }, tag, bot);
const inRoom = (room: Room, bot: Bot, tag: string, text: string) => turn(`/api/groups/${room.id}/messages`, { text: `@${bot.name} ${text.replace("[]", `[${tag}]`)}` }, tag, bot);


const ok = async (method: string, path: string, body?: unknown) => { const got = await api(method, path, body); expect(got.status, `${method} ${path} ${JSON.stringify(got.body).slice(0, 300)}`).toBeLessThan(300); return got.body; };
const KEEPER = "KEEP [] Remind me of the stand name.";
const teach = async (bot: Bot, tag: string, thread: string) => direct(bot, tag, "TEACH [] I need a name for a small bakery stand.", thread);
const idle = () => expect.poll(busy, { timeout: 60_000, interval: 150 }).toBe(false);
/** A turn that has its prompt and waits; `release` lets it answer. */
const hold = async (path: string, body: Record<string, unknown>, tag: string) => { await ok("POST", path, body); await expect.poll(() => handed().some(row => row.tag === tag), { timeout: 45_000, interval: 100 }).toBe(true); return handed().find(row => row.tag === tag)!; };
const release = async (tag: string) => { writeFileSync(join(fixture.info.dataDir, `gate-${tag}`), ""); await expect.poll(() => existsSync(join(fixture.info.dataDir, `late-${tag}`)), { timeout: 20_000 }).toBe(true); await idle(); console.log("TURN STILL ACTIVE", tag, readFileSync(join(fixture.info.dataDir, `late-${tag}`), "utf8")); };
const marks = (threadId: string) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { const table = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_point','memory_deny_line') AND type='table'").get()!.name; return db.prepare(`SELECT reason,count(*) AS n FROM ${table} WHERE thread_id=? GROUP BY reason`).all(threadId); } finally { db.close(); } };
const written = async (threadId: string, word: string, what: string) => { const rows = (await messages(threadId)).filter(row => row.role === "bot" && String(row.text ?? "").includes(word)); console.log("WRITTEN", what, rows.length, JSON.stringify(marks(threadId))); expect(rows.length, `SETUP ${what}: the reply is in the chat`).toBeGreaterThan(0); };
const again = async () => { await fixture.restart(); await signIn(); await idle(); };
const configure = (mode: string) => ok("POST", "/api/memory/action", { action: "configure", mode });
const markedLines = (threadId: string) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { const table = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_point','memory_deny_line') AND type='table'").get()!.name; return db.prepare(`SELECT p.lsn,p.reason,p.revoke_id IN (SELECT revoke_id FROM memory_revoke_audience) AS audience,l.message_id FROM ${table} p LEFT JOIN memory_line_lineage l ON l.lsn=p.lsn AND l.thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=p.thread_id) WHERE p.thread_id=?`).all(threadId); } finally { db.close(); } };


for (const [t, how] of [["qc", "nothing deleted"], ["f1", "free worker, answered, then the asker's own chat deleted"], ["f3", "free worker, answered, then a third bot's chat deleted"], ["fc", "free worker, third bot, nothing deleted"]] as const) it(`Q ${t} a task ${how}`, async () => {
  const word = WORD[t]!, a = await makeBot(`Teal${t}`), w = await makeBot(`Wigeon${t}`), third = await makeBot(`Brant${t}`);
  await configure("active");
  const room = t.endsWith("3") || t === "fc", free = t.startsWith("f"), keep = t.endsWith("c");
  const author = room ? third : a, gone = await newChat(author), side = await newChat(w), asking = room ? await makeRoom(`Rented ${t}`, [third, a]) : undefined, chat = await newChat(a);
  await teach(author, `${t}.teach`, gone);
  if (asking) { await inRoom(asking, third, `${t}.keep`, KEEPER); await written(asking.threadId, word, t); }
  if (!free) await hold(`/api/bots/${w.id}/messages`, { threadId: side, text: `KEEP [${t}.hold] HOLDON wait here` }, `${t}.hold`);
  const line = `SEND [${t}.send] TO=${w.id} WORK<KEEP (${t}.work) The stand is called STANDNAME, order its sign.> Remind me of the stand name first.`;
  await ok("POST", asking ? `/api/groups/${asking.id}/messages` : `/api/bots/${a.id}/messages`, asking ? { text: `@${a.name} ${line}` } : { threadId: chat, text: line });
  await expect.poll(() => handed().find(row => row.tag === `${t}.send`)?.sent?.status, { timeout: 45_000, interval: 150 }).toBe(200);
  if (free) {
    await expect.poll(async () => (await messages(asking?.threadId ?? chat)).some(row => row.copyOf && String(row.text ?? "").includes(word)), { timeout: 60_000, interval: 200, message: "SETUP the answer is in the asker's chat" }).toBe(true); await idle();
    if (!keep) await ok("DELETE", `/api/bots/${author.id}/tasks/${gone}`);
  } else {
  await new Promise(done => setTimeout(done, 3000));
  expect(handed().some(row => row.tag === `${t}.work`), "SETUP the task waits").toBe(false);
  console.log("SENT", t, JSON.stringify(handed().find(row => row.tag === `${t}.send`)!.sent).slice(0, 500));
  await release(`${t}.hold`);
  await new Promise(done => setTimeout(done, 20_000)); }
  await idle();
  const work = handed().find(row => row.tag === `${t}.work`), at = work ? work.prompt.indexOf(word) : -1;
  console.log("QUEUED", t, JSON.stringify({ ran: Boolean(work), sameChat: work?.thread === side, words: at >= 0, around: at >= 0 ? work!.prompt.slice(Math.max(0, at - 160), at + 40) : "", marks: work ? markedLines(work.thread) : null, askerChat: (await messages(asking?.threadId ?? chat)).slice(-3).map(one => [one.role, one.kind, String(one.text ?? "").slice(0, 160)]) }));
  const answer = (await messages(asking?.threadId ?? chat)).filter(one => one.role === "bot" && one.copyOf).map(one => String(one.text ?? "")).join(" | ");
  const wake = handed().filter(row => row.botId === a.id && row.tag !== `${t}.send` && row.tag !== `${t}.teach`).map(row => ({ tag: row.tag, words: row.prompt.includes(word) }));
  const later: Record<string, boolean> = {};
  for (const step of ["now", "restart"]) {
    if (step === "restart") await again();
    later[`worker ${step}`] = (await direct(w, `${t}.w${step}`, "PLAIN [] Which ledger colour today?", work!.thread)).prompt.includes(word); await idle();
    later[`asker ${step}`] = (asking ? await inRoom(asking, a, `${t}.a${step}`, "PLAIN [] Which ledger colour today?") : await direct(a, `${t}.a${step}`, "PLAIN [] Which ledger colour today?", chat)).prompt.includes(word); await idle();
  }
  console.log("AFTER", t, JSON.stringify({ answerHasWords: answer.includes(word), answer: answer.slice(0, 200), wake, later }));
  if (keep) { expect([at >= 0, answer.includes(word), later["worker now"], later["asker now"]], "CONTROL words go everywhere").toEqual([true, true, true, true]); return; }
  expect.soft(later, "Q a later turn is handed the words").toEqual({ "worker now": false, "asker now": false, "worker restart": false, "asker restart": false });
}, 300_000);
