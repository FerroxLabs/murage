// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A direct turn while memory is set aside: a memory file of an older shape, a table with other columns. Nothing was ever deleted. Real server, the owner's routes, an engine stand-in. Synthetic text only.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
afterEach(async () => { await fixture?.close(); });
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const signIn = async () => {
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
type Handed = { tag: string; prompt: string };
const handed = (): Handed[] => { const file = join(fixture.info.dataDir, "handed.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };
const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
const engine = `{
  const tag = [...String(turn.text ?? '').matchAll(/PLAIN \\[([\\w.]+)\\]/g)].at(-1)?.[1];
  saveFs.appendFileSync(savePath.join(process.env.MURAGE_DATA_DIR, 'handed.jsonl'), JSON.stringify({ tag, prompt: [turn.system, JSON.stringify(turn.memoryContext ?? null), turn.text].join('\\n') }) + '\\n');
  emit({ type: 'item.completed', itemType: 'assistant_text', origin: 'engine', text: 'The answer of ' + tag + ' is MAGPIE9001.', threadId: turn.threadId, turnId });
  active.delete(turn.threadId);
  emit({ type: 'turn.completed', ok: true, threadId: turn.threadId, turnId });
  return;
}`;
const launch = async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path'); const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url, context);
      const source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path';\\n" + fs.readFileSync(new URL(url), 'utf8');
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
};
const busy = async () => (await api("GET", "/api/bots?messages=0")).body.bots.some((bot: any) => bot.busy);
const turn = async (path: string, body: Record<string, unknown>, tag: string) => {
  const sent = await api("POST", path, body); console.log("SENT", tag, sent.status, sent.status < 300 ? "" : JSON.stringify(sent.body).slice(0, 300));
  expect(sent.status, `THE TURN ${tag} is taken`).toBeLessThan(300);
  await expect.poll(() => handed().some(row => row.tag === tag), { timeout: 30_000, interval: 150, message: `THE TURN ${tag} reaches the engine` }).toBe(true);
  await expect.poll(busy, { timeout: 30_000, interval: 150 }).toBe(false);
  return handed().find(row => row.tag === tag)!;
};
/** The same words on every version: ids, times, ports and folders taken out. */
const plain = (text: string) => text.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>").replace(/ev-[0-9a-f]{32}/g, "<id>").replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?/g, "<time>").replace(/\b\d{1,2}:\d\d(:\d\d)?\b/g, "<time>").replace(/127\.0\.0\.1:\d+/g, "<host>").replaceAll(fixture.info.dataDir, "<data>");

const marksTable = (db: DatabaseSync) => String(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('memory_deny_point','memory_deny_line')").get()!.name);
/** An older file: the version it says is 13 and the table is not there. */
const older = (db: DatabaseSync) => {
  const meta = db.prepare("SELECT schema_version AS v, installation_id AS id FROM memory_meta WHERE id=1").get() as { v: number; id: string };
  const shape = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='memory_meta'").get()!.sql), triggers = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='memory_meta' AND type='trigger'").all();
  if (!shape.includes(`CHECK(schema_version=${meta.v})`)) throw Error("memory_meta changed its shape");
  db.exec(`PRAGMA foreign_keys=OFF; DROP TABLE ${marksTable(db)}; DROP TABLE memory_meta`);
  db.exec(shape.replace(`CHECK(schema_version=${meta.v})`, "CHECK(schema_version=13)"));
  db.prepare("INSERT INTO memory_meta(id,schema_version,installation_id,mode) VALUES(1,13,?,'off')").run(meta.id);
  for (const one of triggers) db.exec(String(one.sql));
};
const otherColumns = (db: DatabaseSync) => { const name = marksTable(db); db.exec(`PRAGMA foreign_keys=OFF; DROP TABLE ${name}; CREATE TABLE ${name}(x)`); };

for (const [t, name, change] of [["o1", "an older file without the table", older], ["o2", "the table has other columns", otherColumns], ["o0", "a healthy file", null]] as const) it(`O ${t} ${name}`, async () => {
  await launch();
  const made = (await api("POST", "/api/bots", { name: "Dunlin", modelSelection: { instanceId: "late", model: "late-1" } })).body.bot, mate = (await api("POST", "/api/bots", { name: "Knot", modelSelection: { instanceId: "late", model: "late-1" } })).body.bot;
  const chat = (await api("POST", `/api/bots/${made.id}/tasks`, {})).body.task.threadId as string;
  const room = (await api("POST", "/api/groups", { name: "Front desk", memberIds: [made.id, mate.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: made.id } } })).body.group;
  const own = (tag: string, extra = {}) => turn(`/api/bots/${made.id}/messages`, { threadId: chat, text: `PLAIN [${tag}] What is the answer?`, ...extra }, tag);
  const inRoom = (bot: any, tag: string) => turn(`/api/groups/${room.id}/messages`, { text: `@${bot.name} PLAIN [${tag}] What is the answer?` }, tag);
  await own(`${t}.first`); await own(`${t}.second`); await inRoom(mate, `${t}.roomfirst`);
  const lines = async (thread: string) => ((await api("GET", `/api/threads/${thread}/messages?limit=200`)).body.messages as any[]).filter(row => row.kind === "text").map(row => [row.role, row.text]);
  const before = [await lines(chat), await lines(room.threadId)], answer = ((await api("GET", `/api/threads/${chat}/messages?limit=200`)).body.messages as any[]).find(row => row.role === "bot" && row.kind === "text");
  if (change) {
    await fixture.stop();
    const file = join(fixture.info.dataDir, "messages.db"), db = new DatabaseSync(file); change(db); try { db.exec("PRAGMA wal_checkpoint(TRUNCATE)"); db.close(); } catch { /* closed above */ }
  }
  await fixture.restart();
  await signIn();
  const status = await api("GET", "/api/memory/status"), aside = readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /set aside/i.test(line)).map(line => line.slice(0, 220));
  let table: unknown = "not read"; try { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { table = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('memory_deny_point','memory_deny_line')").all().map(row => row.name); } finally { db.close(); } } catch (error) { table = String(error); }
  console.log("STATE", t, JSON.stringify({ status: status.status, hold: status.body?.hold ?? status.body?.holdMessage ?? null, table, aside: aside.slice(0, 3) }));
  if (t === "o1" || t === "o2") expect(/set aside/i.test(JSON.stringify([status.body, aside])), "SETUP state reached: memory is set aside").toBe(true);
  if (t === "o1") expect(table, "SETUP state reached: the table is not there").toEqual([]);
  const next = await own(`${t}.next`), quote = await own(`${t}.quote`, { replyToId: answer.id });
  for (const row of [next, quote]) console.log("PROMPT", row.tag, JSON.stringify(plain(row.prompt).replaceAll(t, "<t>")));
  const held = [`${t}.first`, `${t}.second`].map(tag => next.prompt.includes(`The answer of ${tag} is MAGPIE9001.`));
  console.log("EARLIER ANSWERS", t, JSON.stringify(held));
  // 1.0.25 hands none of them to a direct turn while memory is set aside, and all of them on a healthy file
  expect.soft(held, "O THE PROMPT, earlier answers as on 1.0.25").toEqual(t === "o0" ? [true, true] : [false, false]);
  expect.soft(quote.prompt.includes("deleted or changed"), "O THE QUOTE is not called removed").toBe(false);
  const after = [await lines(chat), await lines(room.threadId)];
  expect.soft([after[0]!.slice(0, before[0]!.length), after[1]], "O THE OWNER sees every line").toEqual(before);
  const roomTurn = await inRoom(made, `${t}.roomnext`);
  console.log("PROMPT", roomTurn.tag, JSON.stringify(plain(roomTurn.prompt).replaceAll(t, "<t>")));
}, 240_000);
