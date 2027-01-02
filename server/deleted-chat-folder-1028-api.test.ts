// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// "Its messages, files and history are removed from this computer": after a chat is deleted, no file in Murage's own folder holds its words.
// A real server and a made-up installation; every file of the data folder is searched, byte by byte, while the app runs and after it closed.
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer; let headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const signIn = async () => { const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string }; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }; };
beforeEach(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { seedFiles: { 'attachment-index-hold': '' }, instrumentationSource: `
    await import(${JSON.stringify(new URL("./testing/idle-load-preload.mjs", import.meta.url).href)});
    const fs = await import('node:fs'); const path = await import('node:path'); const { registerHooks } = await import('node:module');
    // the bot's answer repeats what it was asked, so its words are in the replies and the engine's event log too
    registerHooks({ load(url, context, next) {
      if (url.endsWith('/server/transcript-backfill.ts')) {
        const source = fs.readFileSync(new URL(url), 'utf8'), chunk = 'const attachmentRows = attachmentSizer.next()';
        if (source.split(chunk).length !== 2) throw Error('attachment backfill boundary changed');
        const held = fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, 'attachment-index-hold'));
        if (!held) return next(url, context);
        const gate = JSON.stringify(path.join(process.env.MURAGE_DATA_DIR, 'attachment-index-hold'));
        const waiting = JSON.stringify(path.join(process.env.MURAGE_DATA_DIR, 'attachment-index-waiting'));
        return { format: 'module-typescript', shortCircuit: true, source: source.replace(chunk,
          'if (fixtureHas(' + gate + ')) { fixtureWrite(' + waiting + ', "waiting"); while (stillOpen() && fixtureHas(' + gate + ')) { await serviceFront(); await waiting(new Promise(resolve => setTimeout(resolve, 10))); } if (!stillOpen()) return; } ' + chunk)
          + "\\nimport { existsSync as fixtureHas, writeFileSync as fixtureWrite } from 'node:fs';" };
      }
      if (!url.endsWith('/fake-keeping-driver.ts')) return next(url, context);
      const source = fs.readFileSync(new URL(url), 'utf8'), reply = 'text: KEPT_REPLY, threadId';
      if (source.split(reply).length !== 2) throw Error('kept-session stand-in changed');
      return { format: 'module-typescript', shortCircuit: true, source: source.replace(reply, 'text: "You said: " + (String(turn.text).match(/[A-Z]+MARK[0-9]+/g) ?? []).at(-1), threadId') };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
    const { makeKeepingDriver } = await import(${JSON.stringify(new URL("./testing/fake-keeping-driver.ts", import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeKeepingDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.keep = { driver: 'fakeKeeping', environment: {} };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  await signIn();
}, 180_000);
afterEach(async () => { await fixture?.close(); });
const attachmentIndexHold = () => join(fixture.info.dataDir, "attachment-index-hold");

const ok = async (method: string, path: string, body?: unknown) => { const answer = await api(method, path, body); expect(answer.status, `SETUP ${method} ${path} ${JSON.stringify(answer.body)?.slice(0, 300)}`).toBeLessThan(300); return answer.body; };
/** Every file under the data folder whose name or bytes hold the word (UTF-8 or UTF-16, any case). */
function holding(word: string): string[] {
  const root = fixture.info.dataDir, found: string[] = [], forms = [word.toLowerCase(), word.toLowerCase().split("").join("\0")];
  for (const name of readdirSync(root, { recursive: true }).map(String)) {
    const path = join(root, name);
    if (forms[0] && name.toLowerCase().includes(forms[0])) { found.push(`${name} (name)`); continue; }
    if (!lstatSync(path).isFile()) continue;
    const text = readFileSync(path).toString("latin1").toLowerCase();
    if (forms.some(form => text.includes(form))) found.push(name);
  }
  return found.sort();
}
// A live database can lock or replace a file between listing and reading. Only accept a complete scan.
const scan = <T>(read: () => T) => vi.waitUntil(() => {
  try { return read(); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EBUSY" && code !== "ENOENT") throw error;
    return undefined;
  }
});
/** Which table cells of messages.db still hold the word, for the message of a red row. */
function cells(word: string): string[] {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }), out: string[] = [];
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as Array<{ name: string }>) {
      try { for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) for (const [column, value] of Object.entries(row)) if (String(value).toLowerCase().includes(word.toLowerCase())) out.push(`${name}.${column}`); } catch { /* a virtual table without its module */ }
    }
  } finally { db.close(); }
  return [...new Set(out)];
}
const idle = () => expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.some((bot: any) => bot.busy), { timeout: 30_000, interval: 150 }).toBe(false);
const newBot = async (name: string) => (await ok("POST", "/api/bots", { name, modelSelection: { instanceId: "keep", model: "keep-1" } })).bot as { id: string; threadId: string };
const say = async (bot: string, threadId: string, text: string, extra: object = {}) => { await ok("POST", `/api/bots/${bot}/messages`, { threadId, text, ...extra }); await idle(); };

/** Nothing of the deleted conversation is left while the app runs, after it closed, and after the next start. */
async function gone(words: string[], other: string, verifyLive?: () => Promise<void>) {
  const left = () => scan(() => words.flatMap(word => holding(word).map(name => `${word} in ${name}${name.startsWith("messages.db") ? ` (${cells(word)})` : ""}`)));
  const settled = () => expect.poll(left, { timeout: 20_000, interval: 500 }).toEqual([]);
  await settled().catch(() => {}); expect.soft(await left(), "while the app runs").toEqual([]);
  await verifyLive?.();
  await fixture.stop(); expect.soft(await left(), "after the app closed").toEqual([]);
  await fixture.restart(); await signIn();
  await settled().catch(() => {}); expect.soft(await left(), "after the next start").toEqual([]);
  expect(await scan(() => holding(other)), "the other chat keeps its words").not.toEqual([]);
}
const upload = async (bot: string, threadId: string, name: string, text: string) => {
  const response = await fetch(`${fixture.info.url}/api/files?name=${encodeURIComponent(name)}&botId=${bot}&threadId=${threadId}`, { method: "POST", headers: { ...headers, "content-type": "text/plain" }, body: text });
  expect(response.status).toBe(201);
  return await response.json() as { path: string };
};
const inRoom = async (room: string, threadId: string, text: string) => { await ok("POST", `/api/groups/${room}/messages`, { threadId, text }); await idle(); await expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.groups ?? []).some((group: any) => group.working || group.busyBotId), { timeout: 30_000, interval: 150 }).toBe(false); };

it.each([["with its own attachment", false], ["with an attachment still used by a living chat", true]] as const)("a bot's chat %s", { timeout: 240_000 }, async (_label, shared) => {
  await ok("POST", "/api/memory/action", { action: "configure", mode: "active" });
  const bot = await newBot("Alder"), word = "QUILLMARK7731", other = "TERNMARK4410", filed = "PLOVERMARK3308", named = "HERONMARK5150";
  const chat = (await ok("POST", `/api/bots/${bot.id}/tasks`, {})).task.threadId as string;
  await say(bot.id, bot.threadId, `Keep ${other} in this other chat.`);
  const file = await upload(bot.id, chat, `${named}.txt`, `The plan: ${filed}`);
  expect(file.path).toBeTruthy();
  const name = basename(file.path);
  await say(bot.id, chat, `Remember that the stand is called ${word}. @${file.path}`);
  if (shared) {
    await say(bot.id, bot.threadId, `Keep ${other} with the shared file. @${file.path}`);
    // The living chat models a row saved before the attachment index had reached it.
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      expect(db.prepare("SELECT 1 FROM messages WHERE thread_id=? AND instr(lower(json),?)>0").get(bot.threadId, name)).toBeDefined();
      expect(Number(db.prepare("DELETE FROM attachment_name WHERE thread_id=? AND name=?").run(bot.threadId, name).changes)).toBeGreaterThan(0);
    } finally { db.close(); }
  }
  await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: chat, text: `And again: ${word} is the name.` });
  await say(bot.id, chat, `One more about ${word}, sent while the bot was busy.`);
  await ok("PATCH", `/api/bots/${bot.id}/tasks/${chat}`, { title: `${word} plans` });
  const last = (await ok("GET", `/api/threads/${chat}/messages?limit=50`)).messages.at(-1);
  await ok("POST", `/api/threads/${chat}/messages/${last.id}/reactions`, { emoji: "👎" });
  await ok("GET", `/api/search?q=${word}`);
  for (const item of [word, filed]) expect(await scan(() => holding(item)), "SETUP the words are on disk before the delete").not.toEqual([]);
  const indexState = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
    try { return (db.prepare("SELECT done FROM transcript_index_state WHERE name='attachment_name'").get()?.done ?? 0); }
    finally { db.close(); }
  };
  try {
    await expect.poll(() => existsSync(join(fixture.info.dataDir, "attachment-index-waiting")), { timeout: 20_000 }).toBe(true);
    expect(indexState(), "the attachment index is still backfilling at the Delete request").toBe(0);
    await ok("DELETE", `/api/bots/${bot.id}/tasks/${chat}`);
    expect(indexState(), "Delete returned before the attachment index finished").toBe(0);
  } finally { rmSync(attachmentIndexHold(), { force: true }); }
  await expect.poll(indexState, { timeout: 20_000 }).toBe(1);
  const kept = async () => {
    expect(readFileSync(join(fixture.info.dataDir, "attachments", name), "utf8")).toBe(`The plan: ${filed}`);
    const liveChat = await ok("GET", `/api/threads/${bot.threadId}/messages?limit=50`);
    expect(JSON.stringify(liveChat.messages)).toContain(name);
  };
  await gone(shared ? [word] : [word, filed, named], other, shared ? kept : undefined);
  if (shared) await kept();
});

it("a room's chat, then the room, then a bot", { timeout: 400_000 }, async () => {
  rmSync(attachmentIndexHold(), { force: true });
  const bot = await newBot("Birch"), second = await newBot("Cedar"), other = "TERNMARK4411";
  await say(second.id, second.threadId, `Keep ${other} in this other chat.`);
  const room = (await ok("POST", "/api/groups", { name: "Grove", memberIds: [bot.id, second.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
  const chat = (await ok("POST", `/api/groups/${room.id}/tasks`, {})).group.threadId as string;
  await inRoom(room.id, chat, "The room chat holds WRENMARK1001."); await inRoom(room.id, chat, "@Cedar also WRENMARK1001.");
  await ok("POST", `/api/groups/${room.id}/tasks/${room.threadId}`, {}).catch(() => {});
  await inRoom(room.id, room.threadId, "The room itself holds ROBINMARK2002.");
  await say(bot.id, bot.threadId, "The bot holds FINCHMARK3003.");
  await ok("GET", "/api/search?q=WRENMARK1001");
  for (const word of ["WRENMARK1001", "ROBINMARK2002", "FINCHMARK3003"]) expect(await scan(() => holding(word)), "SETUP the words are on disk before the delete").not.toEqual([]);
  await ok("DELETE", `/api/groups/${room.id}/tasks/${chat}`); await gone(["WRENMARK1001"], other);
  await ok("DELETE", `/api/groups/${room.id}`); await gone(["ROBINMARK2002"], other);
  await ok("DELETE", `/api/bots/${bot.id}`); await gone(["FINCHMARK3003"], other);
});
