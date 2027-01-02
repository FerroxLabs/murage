// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// More booted rows: what later turns are handed after a chat is deleted (a stopped turn, a project desk with memory on and off, answers to an earlier line). Real server, the owner's routes, an engine stand-in. Synthetic text only.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const WORD: Record<string, string> = { c3: "PLOVER6614", c1: "KNOTTE5503", c2: "RUFFLE4408", e4r: "SANDER1120", e4n: "TURNST2231", e4d: "WHIMBR3342", e4c: "CURLEW4453", e4x: "AVOCET5564", e1: "GANNET6675", e2: "PETREL7786", e3s: "SKUAAA9908", e3c: "TERNNN1019" };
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

/** Two unrelated replies of the desk: one written before the chat that goes, one after it (printed only: it may rest on that chat). */
const PLAINS = (t: string) => [`${PLAIN} for ${t}.first`, `${PLAIN} for ${t}.second`];
const configure = (mode: string) => ok("POST", "/api/memory/action", { action: "configure", mode });
for (const [t, when] of [["c1", "memory off after the delete"], ["c2", "memory off before the delete"]] as const) it(`C ${t} desk, ${when}`, async () => {
  const word = WORD[t]!, writer = await makeBot(`Larch${t}`), other = await makeBot(`Maple${t}`), room = await makeRoom(`Desk ${t}`, [writer, other], { channelProject: { goal: "Open the weekend stand" } }), desk = `desk-${t}`;
  await configure("active");
  await addDesk(writer, room, desk);
  await direct(writer, `${t}.first`, "PLAIN [] Which ledger colour today?", desk);
  const gone = await newChat(writer); await teach(writer, `${t}.teach`, gone);
  await direct(writer, `${t}.keep`, KEEPER, desk); await written(desk, word, t);
  await direct(writer, `${t}.second`, "PLAIN [] Which ledger colour today?", desk);
  /** One question on the desk, answered; what its prompt held. */
  const ask = async (step: string) => {
    const row = await direct(writer, `${t}.${step}`, ASK, desk), rows = await messages(desk), at = rows.findIndex(one => one.role === "user" && String(one.text).includes(`[${t}.${step}]`));
    const answered = rows.slice(at + 1).some(one => one.role === "bot" && one.text === "noted"), plains = PLAINS(t).map(text => row.prompt.includes(text));
    const lines = rows.filter(one => one.role === "bot" && one.kind === "text").map(one => String(one.text).slice(0, 60));
    console.log("DESK", t, step, JSON.stringify({ answered, resumed: row.resumed, word: row.prompt.includes(word), first: plains[0], second: plains[1], tools: Object.fromEntries(Object.entries(row.tools).map(([name, tool]) => [name, tool.status])), notes: row.prompt.match(/\[?Reply withheld[^\]\n]*/g) ?? [] }), "SCREEN", JSON.stringify(lines), JSON.stringify(marks(desk)));
    expect(answered, `SETUP the stand-in answers: ${step}`).toBe(true);
    return { word: row.prompt.includes(word), first: plains[0], second: plains[1] };
  };
  const off = async () => { await configure("off"); };
  if (t === "c2") await off();
  const before = await ask("before");
  if (t === "c1") { await off(); expect(await ask("beforeoff"), "SETUP memory off, before the delete").toEqual({ word: true, first: true, second: true }); await configure("active"); }
  expect(before.word, "SETUP state reached").toBe(true);
  await drop(writer, gone);
  if (t === "c1") {
    const on = await ask("on");
    expect.soft(on.word, "MEMORY ON, THE DESK").toBe(false);
    expect.soft(on.first, "MEMORY ON, unrelated reply, written before").toBe(before.first);
    await off();
  }
  for (const step of ["off", "offagain"]) {
    if (step === "offagain") await again();
    const seen = await ask(step);
    expect.soft(seen.word, `C MEMORY OFF, THE DESK (${step})`).toBe(false);
    expect.soft(seen.first, `MEMORY OFF, unrelated reply, written before (${step})`).toBe(true);
  }
  await configure("active");
}, 300_000);

/** Why every reply up to the delete is kept, and not only the ones a record names: a turn is handed its own chat's lines, and no record says which. */
it("C c3 desk, a reply that repeats the word with memory off, from the desk's own lines alone", async () => {
  const t = "c3", word = WORD[t]!, writer = await makeBot(`Larch${t}`), desk = await newChat(writer);
  await configure("active");
  await direct(writer, `${t}.first`, "PLAIN [] Which ledger colour today?", desk);
  const gone = await newChat(writer); await teach(writer, `${t}.teach`, gone);
  await direct(writer, `${t}.keep`, KEEPER, desk);
  await configure("off");
  const again = await direct(writer, `${t}.repeat`, KEEPER, desk), said = async () => (await messages(desk)).filter(one => one.role === "bot" && String(one.text).includes(word)).length;
  expect([again.prompt.includes(word), await said()], "SETUP the second reply repeats it from the desk").toEqual([true, 2]);
  await drop(writer, gone);
  const after = await direct(writer, `${t}.after`, ASK, desk);
  expect(after.prompt.includes("MAGPIE9001"), "a reply from before the first marked one stays").toBe(true);
  expect(after.prompt.includes(word), "NEITHER THE FIRST REPLY NOR ITS REPEAT").toBe(false);
  expect(await said(), "the owner still sees both").toBe(2);
  await configure("active");
}, 300_000);

/** A turn stopped before it wrote anything, then the next one in the same place. */
for (const [t, place, first, drops] of [["e4r", "room", true, true], ["e4n", "room", false, true], ["e4d", "desk", true, true], ["e4x", "desk", false, true], ["e4c", "room", true, false]] as const) it(`E4 ${t} ${place}, stopped turn, ${first ? "a session begun before" : "a session of its own"}${drops ? "" : ", nothing deleted"}`, async () => {
  const word = WORD[t]!, writer = await makeBot(`Rowan${t}`, "kept"), other = await makeBot(`Sorrel${t}`), room = await makeRoom(`Desk ${t}`, [writer, other], place === "desk" ? { channelProject: { goal: "Open the weekend stand" } } : {}), desk = `desk-${t}`;
  await configure("active");
  if (place === "desk") await addDesk(writer, room, desk);
  const where = place === "desk" ? desk : room.threadId, say = (tag: string, text: string) => place === "desk" ? direct(writer, tag, text, desk) : inRoom(room, writer, tag, text);
  if (first) await say(`${t}.plain`, "PLAIN [] Which ledger colour today?");
  const gone = await newChat(writer); await teach(writer, `${t}.teach`, gone);
  const line = `KEEP [${t}.late] HOLDON Remind me of the stand name.`;
  const row = await (place === "desk" ? hold(`/api/bots/${writer.id}/messages`, { threadId: desk, text: line }, `${t}.late`) : hold(`/api/groups/${room.id}/messages`, { text: `@${writer.name} ${line}` }, `${t}.late`));
  expect(row.prompt.includes(word), "SETUP state reached").toBe(true);
  if (drops) await drop(writer, gone);
  const stop = place === "desk" ? await api("POST", `/api/bots/${writer.id}/interrupt`, { threadId: desk }) : await api("POST", `/api/groups/${room.id}/interrupt`, {});
  expect(stop.status, JSON.stringify(stop.body)).toBeLessThan(300); await idle();
  const rows = await messages(where), at = rows.findIndex(one => String(one.text).includes(`[${t}.late]`)), after = rows.slice(at + 1).map(one => [one.role, one.kind, String(one.text ?? "").slice(0, 80)]);
  expect(rows.slice(at + 1).some(one => one.role === "bot" && one.kind === "text" && String(one.text).includes(word)), "SETUP the turn ended without a line").toBe(false);
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); let sessions: unknown;
  try { sessions = { kept: db.prepare("SELECT native_session,first_lsn,last_lsn FROM memory_session_lineage WHERE thread_id=?").all(where), ended: db.prepare("SELECT native_session,revoke_id FROM memory_deny_session WHERE thread_id=?").all(where), receipts: db.prepare("SELECT native_session,state,count(*) AS n FROM memory_disclosures WHERE thread_id=? GROUP BY 1,2").all(where), marks: marks(where) }; } finally { db.close(); }
  const next = await say(`${t}.next`, ASK);
  console.log("STOPPED", t, JSON.stringify({ held: { resumed: row.resumed, sid: row.sid }, next: { resumed: next.resumed, sid: next.sid, same: next.sid === row.sid, session: next.held.includes(word), prompt: next.prompt.includes(word), tools: Object.entries(next.tools).filter(([, tool]) => JSON.stringify(tool.result).includes(word)).map(([name]) => name) }, after, sessions }));
  if (!drops) { expect([next.resumed, next.sid], "CONTROL the session goes on after a stop").toEqual([true, row.sid]); return; }
  expect.soft(places(next, word), "E4 THE NEXT TURN").toEqual([]);
}, 300_000);

/** A worker's answer relayed into the asker's chat; the worker's own chat stays, the one it learned from goes. */
const relayed = async (t: string, held: boolean) => {
  await configure("active");
  const asker = await makeBot(`Teal${t}`), worker = await makeBot(`Wigeon${t}`), gone = await newChat(worker), chat = await newChat(asker);
  await teach(worker, `${t}.teach`, gone); const side = await newChat(worker);
  await direct(asker, `${t}.plain`, "PLAIN [] Which ledger colour today?", chat);
  await ok("POST", `/api/bots/${asker.id}/messages`, { threadId: chat, text: `SEND [${t}.send] TO=${worker.id} WORK<KEEP (${t}.work) ${held ? "HOLDON " : ""}Remind me of the stand name.>` });
  await expect.poll(() => handed().some(row => row.tag === `${t}.work`), { timeout: 60_000, interval: 150, message: "SETUP the worker ran" }).toBe(true);
  expect(handed().find(row => row.tag === `${t}.work`)!.thread, "SETUP the worker answered in a chat that stays").toBe(side);
  const copy = async () => { let found: any; await expect.poll(async () => Boolean(found = (await messages(chat)).find(row => row.copyOf && String(row.text ?? "").includes(WORD[t]!))), { timeout: 45_000, interval: 200, message: "SETUP the answer is in the asker's chat" }).toBe(true); return found; };
  return { asker, worker, gone, chat, side, copy };
};
const markedLines = (threadId: string) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { const table = db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('memory_deny_point','memory_deny_line') AND type='table'").get()!.name; return db.prepare(`SELECT p.lsn,p.reason,p.revoke_id IN (SELECT revoke_id FROM memory_revoke_audience) AS audience,l.message_id FROM ${table} p LEFT JOIN memory_line_lineage l ON l.lsn=p.lsn AND l.thread_no=(SELECT no FROM memory_thread_no WHERE thread_id=p.thread_id) WHERE p.thread_id=?`).all(threadId); } finally { db.close(); } };
const askAbout = (bot: Bot, chat: string, tag: string, text: string, replyToId: string) => turn(`/api/bots/${bot.id}/messages`, { threadId: chat, text: text.replace("[]", `[${tag}]`), replyToId }, tag, bot);

for (const t of ["e1", "e2"] as const) it(`${t.toUpperCase()} an answer to a relayed line, ${t === "e1" ? "written before" : "written after"}`, async () => {
  const word = WORD[t]!, { asker, worker, gone, chat, copy } = await relayed(t, false), line = await copy(); await idle();
  const first = await askAbout(asker, chat, `${t}.${t === "e1" ? "quote" : "probe"}`, "PLAIN [] Thanks, noted.", line.id);
  expect(first.prompt.includes(word), "SETUP state reached").toBe(true);
  if (t === "e2") {
    await drop(worker, gone);
    const quoted = await askAbout(asker, chat, "e2.quote", ASK, line.id);
    expect((await messages(chat)).find(row => String(row.text).includes("[e2.quote]"))?.replyToId, "SETUP the answer points at the line").toBe(line.id);
    expect.soft(places(quoted, word), "E2 THE TURN OF THE ANSWER, memory on").toEqual([]);
    await configure("off");
    expect.soft(places(await askAbout(asker, chat, "e2.quoteoff", ASK, line.id), word), "E2 THE TURN OF THE ANSWER, memory off").toEqual([]);
    await configure("active"); return;
  }
  /** The replay's own line of the owner's answer, with what it quotes. */
  const lineOf = (row: Handed) => row.prompt.split("\n").filter(text => /^[^"]*User: .*(e1\.quote|replying to)/.test(text)).map(text => text.slice(0, 400));
  const before = await direct(asker, "e1.before", ASK, chat); console.log("QUOTE before", JSON.stringify(lineOf(before)));
  expect(before.resumed, "SETUP a fresh replay").toBe(false);
  expect(lineOf(before).some(text => text.includes("replying to") && text.includes(word)), "SETUP state reached: the replayed answer quotes the line").toBe(true);
  await drop(worker, gone);
  for (const step of ["on", "off", "restart"]) {
    if (step === "off") await configure("off"); if (step === "restart") { await configure("active"); await again(); }
    const seen = await direct(asker, `e1.${step}`, ASK, chat);
    expect(seen.resumed, "SETUP a fresh replay").toBe(false); console.log("QUOTE", step, JSON.stringify(lineOf(seen)), JSON.stringify(markedLines(chat)));
    expect.soft(places(seen, word), `E1 THE NEXT TURN, ${step === "off" ? "memory off" : step === "on" ? "memory on" : "memory on, after a restart"}`).toEqual([]);
  }
}, 300_000);

for (const t of ["e3s", "e3c"] as const) it(`E3 ${t} a relayed line still owed, stopped hand-off${t === "e3c" ? ", nothing deleted" : ""}`, async () => {
  const word = WORD[t]!, { asker, worker, gone, chat, copy } = await relayed(t, true);
  await expect.poll(async () => (await messages(chat)).some(row => row.role === "bot" && row.text === "noted"), { timeout: 30_000 }).toBe(true);
  expect((await api("POST", `/api/bots/${asker.id}/interrupt`, { threadId: chat })).status).toBeLessThan(300);
  const turns = () => handed().filter(row => row.thread === chat).length, ran = turns();
  await release(`${t}.work`); const line = await copy(); await idle();
  const owed = () => { const saved = JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")), bot = (Array.isArray(saved) ? saved : saved.bots).find((one: any) => one.id === asker.id); return (bot.tasks.find((one: any) => one.threadId === chat)?.externalUpdates ?? []) as string[]; };
  console.log("SINCE", t, JSON.stringify(handed().filter(row => row.thread === chat).slice(ran).map(row => [row.tag, row.prompt.includes(word)])), JSON.stringify((await messages(chat)).slice(-3).map(row => [row.role, row.kind, Boolean(row.copyOf), String(row.text ?? row.tool?.name ?? "").slice(0, 90)])), JSON.stringify(owed()));
  await expect.poll(owed, { timeout: 15_000, message: "SETUP the line is owed" }).toContain(line.id);
  expect(turns(), "SETUP no turn of the asker since").toBe(ran);
  if (t !== "e3c") await drop(worker, gone);
  const next = await direct(asker, `${t}.next`, ASK, chat);
  console.log("OWED", t, JSON.stringify({ prompt: next.prompt.includes(word), preamble: next.prompt.includes("added outside your session"), line: next.prompt.includes("replied to the delegated task") }));
  if (t === "e3c") { expect(next.prompt.includes(word), "CONTROL an owed line is handed over").toBe(true); return; }
  expect.soft(places(next, word), "E3 THE ASKER'S NEXT TURN").toEqual([]);
}, 300_000);
