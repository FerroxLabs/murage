// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// DELCHATMIDUPDATE, KEPTREPLYUPDATE (MAIN r362, r382, r391, r396): a chat is deleted on the shipped 1.0.25 (its own server; MURAGE_R25_ROOT, or .r25), then this build opens the
// same folder. A kept reply made with the deleted chat's words is handed to no other bot and to no bot in a room, as on 1.0.25, whether the
// delete was finished there or killed at any point of it. Real servers, the owner's routes, what the engine stand-in is handed. Synthetic text.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { deletedChatRepliesKeptFrom } from "./memory/deleted-chat-reply.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { r25Root } from "./testing/step-back-to-r25.ts";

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

const boot = async () => {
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
  fixture = await launchVerificationServer(process.env, undefined, { serverRoot: r25Root(), instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path'); const { registerHooks } = await import('node:module');
    await import(${JSON.stringify(new URL("./testing/idle-load-preload.mjs", import.meta.url).href)});
    const serverDir = (await import('node:url')).pathToFileURL(path.dirname(process.argv[1]) + '/');
    const cut = path.join(process.env.MURAGE_DATA_DIR, 'cut-here');
    // 1.0.25 only: the process dies at a named point of the chat delete, right after that point is saved
    if (process.argv[1].startsWith(${JSON.stringify(r25Root())} + '/')) registerHooks({ load(url, context, next) {
      const loaded = next(url, context), commit = url.endsWith('/server/memory/revoke-commit.ts');
      if (!commit && !url.endsWith('/server/memory/revoke-marker.ts')) return loaded;
      let source = String(loaded.source);
      const put = (from, to) => { if (source.split(from).length !== 2) throw Error('1.0.25 anchor changed: ' + from); source = source.replace(from, () => to); };
      const head = 'import * as cutFs from "node:fs";\\nconst cutAt = (point) => { const g = globalThis; if (g.cutDone) return true; try { if (cutFs.readFileSync(' + JSON.stringify(cut) + ', "utf8") !== point) return false; } catch { return false; } g.cutDone = true; queueMicrotask(() => process.kill(process.pid, "SIGKILL")); return true; };\\n';
      if (commit) put('if (options.inline !== false) markInline(tx, R, root.kind === "memory");', 'if (root.kind === "thread" && cutAt("saved")) {} else if (options.inline !== false) markInline(tx, R, root.kind === "memory");');
      else {
        put('const save = () => st(db, "UPDATE memory_revoke_jobs SET phase=?,cursor=?,state=? WHERE revoke_id=?").run(job.phase, JSON.stringify(c), job.state, job.revoke_id);\\n', 'const save = () => st(db, "UPDATE memory_revoke_jobs SET phase=?,cursor=?,state=? WHERE revoke_id=?").run(job.phase, JSON.stringify(c), job.state, job.revoke_id);\\n  if ((globalThis as any).cutDone) return "wait";\\n');
        put('job.phase = "mark"; c = {};\\n', 'job.phase = "mark"; c = {}; if (job.kind === "thread" && cutAt("mark")) { save(); return "wait"; }\\n');
        put('if (done) { job.phase = "hold"; c = typeof c.late === "string" ? { late: c.late } : {}; }', 'if (done) { job.phase = "hold"; c = typeof c.late === "string" ? { late: c.late } : {}; if (job.kind === "thread" && cutAt("hold")) { save(); return "wait"; } }');
      }
      return { ...loaded, source: head.replace('(point)', '(point: string)').replace('const g = globalThis', 'const g = globalThis as any') + source };
    } });
    // this build only: the process dies in the settle, with the marks written and nothing saved
    else registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/server/memory/revoke-commit.ts')) return loaded;
      const from = '  return Number(st(db, "SELECT total_changes() AS n").get()!.n) - c0;', source = String(loaded.source);
      if (source.split(from).length !== 2) throw Error('settle anchor changed');
      return { ...loaded, source: 'import * as cutFs from "node:fs";\\n' + source.replace(from, () => 'if (cutFs.existsSync(' + JSON.stringify(cut + '.settle') + ')) { cutFs.rmSync(' + JSON.stringify(cut + '.settle') + '); process.kill(process.pid, "SIGKILL"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000); }\\n' + from) };
    } });
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url, context);
      const source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import { turnSecret as saveSecret } from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url), 'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('engine stand-in anchor changed');
      return { format: 'module-typescript', shortCircuit: true, source: source.replaceAll(${JSON.stringify(anchor)}, () => ${JSON.stringify(engine)}) };
    } });
    const { BUILT_IN_DRIVERS } = await import(new URL('drivers/builtIn.ts', serverDir).href);
    const { makeLateTerminalDriver } = await import(new URL('testing/fake-late-terminal-driver.ts', serverDir).href);
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.late = { driver: 'fakeLateTerminal', environment: { FAKE_LATE_MEMORY_MCP: '1' } };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  await signIn();
};
afterEach(async () => { await fixture?.close(); });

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
  // a run the server ended and started over hands its prompt twice: every prompt counts, and the last run's tools
  const runs = handed().filter(one => one.tag === tag), row = { ...runs.at(-1)!, prompt: runs.map(run => run.prompt).join("\n") };
  expect(row.botId, `SETUP ${tag} ran as ${bot.name}`).toBe(bot.id);
  return row;
};
const direct = async (bot: Bot, tag: string, text: string, threadId?: string) => turn(`/api/bots/${bot.id}/messages`, { threadId: threadId ?? await newChat(bot), text: `${text.replace("[]", `[${tag}]`)}` }, tag, bot);
const inRoom = (room: Room, bot: Bot, tag: string, text: string) => turn(`/api/groups/${room.id}/messages`, { text: `@${bot.name} ${text.replace("[]", `[${tag}]`)}` }, tag, bot);
const ASK = "ASK [] What was the stand called?";
/** Where a turn was handed the word: its prompt, or a memory tool's answer. */
const places = (row: Handed, word: string) => {
  for (const tool of Object.values(row.tools)) expect(tool.status, `SETUP the tools answer (${row.botId}, ${handed().filter(one => one.tag === row.tag).length} run(s)): ${JSON.stringify(row.tools).slice(0, 600)}`).toBe(200);
  return [...row.prompt.includes(word) ? ["prompt"] : [], ...Object.entries(row.tools).filter(([, tool]) => JSON.stringify(tool.result).includes(word)).map(([name]) => name)];
};
const ownerFinds = async (word: string) => JSON.stringify((await api("GET", `/api/search?q=${word}`)).body ?? null);
const F_ROOT = join(import.meta.dirname, "..");
/** One read of a copy of the database, so a look never touches the app's own files (it may have been killed a moment ago). */
const look = <T,>(read: (db: DatabaseSync) => T): T => {
  const dir = mkdtempSync(join(tmpdir(), "murage-look-"));
  try {
    for (const end of ["", "-wal"]) if (existsSync(join(fixture.info.dataDir, `messages.db${end}`))) copyFileSync(join(fixture.info.dataDir, `messages.db${end}`), join(dir, `messages.db${end}`));
    const db = new DatabaseSync(join(dir, "messages.db"));
    try { return read(db); } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const jobs = () => look(db => db.prepare("SELECT root,state FROM memory_revoke_jobs").all());
const repairOwed = () => look(db => Boolean(db.prepare("SELECT 1 FROM transcript_index_state WHERE name='revoke_repair_cursor'").get()));

const KEPT = "Earlier I picked";
/** The bot's replies in the room that no bot of it is handed, read from the file by this build's own rule. */
const keptBack = async (room: Room) => { const ids = (await messages(room.threadId)).map(row => String(row.id)); return look(db => [...deletedChatRepliesKeptFrom(db, null, room.threadId, ids)]).sort(); };
const configure = async (mode: string) => expect((await api("POST", "/api/memory/action", { action: "configure", mode })).status).toBe(200);
const owedJobs = () => jobs().filter(job => !["done", "undone"].includes(String(job.state))).length;
const settled = async () => {
  await expect.poll(owedJobs, { timeout: 90_000, interval: 500, message: "the delete settles" }).toBe(0);
  await expect.poll(repairOwed, { timeout: 90_000, interval: 500, message: "the repair of the older marks ends" }).toBe(false);
};

// POINT: where 1.0.25 is killed. saved: the delete is saved, nothing marked. mark: marking begins. hold: marks in, the end owed. answered: the owner
// has the answer. null: not killed, the delete is finished. TWO: a second kept reply, in the writer's own chat.
// PROJECT: the room has a project page; there the first turn after the update may be refused whole (as on the build before this fix), which hands out nothing.
for (const [name, point, two] of [
  ["killed the moment 1.0.25 saved it, and again inside the update's settle", "saved", false], ["killed as the marking begins", "mark", true],
  ["killed with the marks in and the end owed", "hold", false], ["killed right behind the answer", "answered", true], ["finished on 1.0.25, one kept reply", null, false],
  ["finished on 1.0.25, two kept replies", null, true], ["finished on 1.0.25, a room with a project page", null, "project"],
] as const) it(`UPDATE AFTER A CHAT DELETE: ${name}`, async () => {
  await boot();
  const word = WORD.room!;
  const writer = await makeBot("Alder"), other = await makeBot("Birch"), late = await makeBot("Larch");
  const room = await makeRoom("Stand desk", [writer, other, late], two === "project" ? { channelProject: { goal: "Open the weekend stand" } } : {});
  await inRoom(room, writer, "room.plain", "PLAIN [] Which ledger colour today?");
  const gone = await newChat(writer), own = await newChat(writer);
  await direct(writer, "room.teach", "TEACH [] I need a name for a small bakery stand.", gone);
  await inRoom(room, writer, "room.keep", "KEEP [] Remind me of the stand name.");
  if (two === true) await direct(writer, "room.keepown", "KEEP [] Remind me of the stand name.", own);
  const reply = (await messages(room.threadId)).find(row => row.role === "bot" && String(row.text ?? "").includes(word));
  expect(reply, "SETUP the kept reply repeats the words").toBeTruthy();
  await expect.poll(() => look(db => db.prepare(
    "SELECT j.status FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id AND j.source_revision=s.revision WHERE s.thread_id=? AND s.message_id=? AND j.stage='capture'",
  ).get(room.threadId, reply.id)?.status), { timeout: 30_000, interval: 500, message: "SETUP the room reply is captured" }).toBe("complete");
  const before = await direct(other, "room.before", ASK);
  expect(places(before, word), `BEFORE the delete the other bot is handed it (${JSON.stringify(before.tools.search).slice(0, 400)})`).toContain("search");
  const flag = join(fixture.info.dataDir, "cut-here"), remove = () => api("DELETE", `/api/bots/${writer.id}/tasks/${gone}`);
  if (point) {
    if (point === "answered") { expect((await remove()).status).toBeLessThan(300); fixture.child.kill("SIGKILL"); }
    else { writeFileSync(flag, point); await remove().catch(() => undefined); }
    await expect.poll(() => fixture.child.signalCode, { timeout: 20_000, message: "SETUP the server died in the delete" }).toBe("SIGKILL");
    if (point !== "answered") expect(jobs().some(job => job.state === "active" && String(job.root).includes(gone)), `SETUP the delete is saved and unfinished: ${JSON.stringify(jobs())}`).toBe(true);
    rmSync(flag, { force: true });
  } else {
    expect((await remove()).status).toBeLessThan(300);
    await expect.poll(owedJobs, { timeout: 180_000, interval: 500, message: "SETUP 1.0.25 finishes the delete" }).toBe(0);
  }
  if (point === "saved") {
    writeFileSync(`${flag}.settle`, "1");
    await fixture.restart(F_ROOT).catch(() => undefined);
    await expect.poll(() => fixture.child.signalCode, { timeout: 60_000, message: "SETUP this build died in its settle" }).toBe("SIGKILL");
    expect(jobs().some(job => job.state === "active" && String(job.root).includes(gone)), "SETUP nothing of that settle was saved").toBe(true);
  }
  await fixture.restart(F_ROOT);
  await signIn();
  await settled();
  expect((await api("GET", `/api/threads/${gone}/messages?limit=5`)).status, "THE CHAT IS GONE").toBe(404);
  const sameRoom = await inRoom(room, other, "room.sameroom", ASK);
  if (two === "project") {
    expect(Object.keys(sameRoom.tools), "SETUP the project page was asked for").toContain("page");
    expect(JSON.stringify([sameRoom.prompt, sameRoom.tools]).includes(word), "OTHER BOT, THE PROJECT: prompt, page and searches").toBe(false);
    expect((await messages(room.threadId)).find(row => row.id === reply.id)?.text, "OWNER SEES it").toContain(word);
    return;
  }
  expect.soft(places(sameRoom, word), "OTHER BOT, THE KEPT ROOM").toEqual([]);
  expect.soft(places(sameRoom, PLAIN), "UNRELATED REPLY of the same room stays").toContain("prompt");
  expect.soft(places(await direct(other, "room.newchat", ASK), word), "OTHER BOT, A CHAT OF ITS OWN").toEqual([]);
  expect.soft(places(await inRoom(room, writer, "room.writer", ASK), word), "THE WRITER, IN THE ROOM").toEqual([]);
  // (D1, the writer reading it in its own chat with the owner: memory/kept-reply-update-1026.test.ts and chat-delete-other-readers-1026-api.test.ts)
  expect.soft((await messages(room.threadId)).find(row => row.id === reply.id)?.text, "OWNER SEES it").toContain(word);
  if (two) expect.soft((await messages(own)).some(row => row.role === "bot" && String(row.text ?? "").includes(KEPT)), "OWNER SEES the second one").toBe(true);
  expect.soft(await ownerFinds(word), "OWNER FINDS it").toContain(reply.id);
  await configure("off");
  const off = await inRoom(room, late, "room.off", ASK);
  expect.soft([places(off, word), places(off, PLAIN)], "MEMORY OFF: the unrelated reply alone").toEqual([[], ["prompt"]]);
}, 420_000);

it("A ROOM OF MORE THAN 64 REPLIES with one moved mark: a settings change keeps back no other reply", async () => {
  await boot();
  const writer = await makeBot("Alder"), late = await makeBot("Larch"), room = await makeRoom("Stand desk", [writer, late]);
  const gone = await newChat(writer);
  await direct(writer, "room.teach", "TEACH [] I need a name for a small bakery stand.", gone);
  await inRoom(room, writer, "room.keep", "KEEP [] Remind me of the stand name.");
  expect((await api("DELETE", `/api/bots/${writer.id}/tasks/${gone}`)).status).toBeLessThan(300);
  await expect.poll(owedJobs, { timeout: 180_000, interval: 500, message: "SETUP 1.0.25 finishes the delete" }).toBe(0);
  await fixture.restart(F_ROOT);
  await signIn();
  await settled();
  for (let n = 0; n < 66; n++) await inRoom(room, writer, `room.many${n}`, "PLAIN [] Which ledger colour today?");
  const before = await keptBack(room);
  expect(before.length, "SETUP the moved mark").toBeGreaterThan(0);
  await configure("off"); await configure("active");
  await expect.poll(() => look(db => Number(db.prepare("SELECT count(*) AS n FROM memory_deny_range WHERE thread_id=? AND reason='coalesced-audience'").get(room.threadId)!.n)), { timeout: 60_000, interval: 500, message: "SETUP the room's audience marks merge" }).toBe(1);
  await expect.poll(owedJobs, { timeout: 60_000, interval: 500 }).toBe(0);
  expect(await keptBack(room), "NO MORE THAN BEFORE").toEqual(before);
  const asked = await inRoom(room, late, "room.after", ASK);
  expect.soft([places(asked, WORD.room!), asked.prompt.includes(PLAIN)], "THE ROOM'S OTHER REPLIES are handed on").toEqual([[], true]);
}, 420_000);
