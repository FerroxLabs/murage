// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.26 H211 (b2), _small/DESIGN-H211-AUTORETRY-1026.md rev 5, file S rows W14 for the Forget TOOL (owners: this witness and the fix =
// q1026-forgetresend; the design = q1026-h211-design; rulings = MAIN; OPEN NO-OWNER none). Made-up words only.
// Entry: the shipped send route of a started server with the memory core on. The owner says one line in a bot's own chat; that turn's fake
// engine calls POST /api/internal/memory/forget ONCE with the turn's own memory credential (memory/routes.ts memoryAgentRoute, S4 tool wrapper).
// W14 tool by id / tool words: after that Forget, an automatic retry carrying the stamp read before it (?autoRetry=<stamp>) is refused 409 by
// admission (index.ts handleRequest, A1) with nothing stored in any table of messages.db; the same request made before the Forget is stored.
// On the base, which has no GET, a row sends a fixed autoRetry value (so the base stores it). W14 NULL-WHILE-HELD has its own file
// (forget-stamp-tool-held-1026-api.test.ts): after these rows' tool turns the shared working folder holds a download entry, so a later
// tool turn starts marked and its Forget is refused MEMORY_FORGET_OUTSIDE_TURN before it can be held.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { forgetRows } from "./memory/forgotten-phrases.ts";
import { raiseLevel } from "./testing/raise-level.ts";

/** The base answers no stamp route: its rows send this value (nothing on the base reads it). */
const BASE_STAMP = "base-has-no-stamp";
const PLAN = "forget-stamp-tool-plan.json", RESULT = "forget-stamp-tool-result.json";
let server: VerificationServer, desktop: Record<string, string>;

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${server.info.url}${path}`, {
    method, signal: AbortSignal.timeout(30_000),
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...desktop },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: json };
}
const stamp = async (): Promise<string> => {
  const read = await call("GET", "/api/forget-stamp");
  if (read.status === 404) return BASE_STAMP;
  expect(read.status, `set-up: the stamp read ${JSON.stringify(read.body)}`).toBe(200);
  expect(typeof read.body?.stamp, "set-up: the stamp is a string while no Forget runs").toBe("string");
  return read.body.stamp;
};
/** Every table of messages.db whose rows hold `phrase`. */
const kept = (phrase: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((row) => row.name);
    return tables.filter((table) => {
      try { return (db.prepare(`SELECT * FROM "${table.replaceAll('"', '""')}"`).all() as Array<Record<string, unknown>>).some((row) => JSON.stringify(row).includes(phrase)); }
      catch { return false; }
    });
  } finally { db.close(); }
};
type Bot = { id: string; threadId: string };
async function newBot(name: string, instanceId = "stampsender"): Promise<Bot> {
  const made = await call("POST", "/api/bots", { name, modelSelection: { instanceId, model: "late-1" }, requireAvailableModel: true });
  expect(made.status, `set-up: bot ${JSON.stringify(made.body)}`).toBe(201);
  expect(made.body.bot.modelSelection.instanceId).toBe(instanceId);
  if (instanceId === "stamptool") expect((await raiseLevel(call, made.body.bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  return made.body.bot;
}
const retry = (bot: Bot, text: string, value: string) =>
  call("POST", `/api/bots/${bot.id}/messages?autoRetry=${encodeURIComponent(value)}`, { text, threadId: bot.threadId, sendId: randomUUID() });
const idle = async (botId: string) => {
  for (const end = Date.now() + 60_000; Date.now() < end;) {
    if ((await call("GET", "/api/bots")).body.bots.find((entry: any) => entry.id === botId)?.busy !== true) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw Error("set-up: the bot did not go idle");
};
/** The owner's line in the tool bot's own chat; its engine makes the one forget call of PLAN. */
async function toolForget(bot: Bot, line: string, body: Record<string, unknown>) {
  rmSync(join(server.info.dataDir, RESULT), { force: true });
  writeFileSync(join(server.info.dataDir, PLAN), JSON.stringify({ route: "/api/internal/memory/forget", body }));
  const said = await call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line });
  expect(said.status, `set-up: the owner's line is taken (${JSON.stringify(said.body)?.slice(0, 300)})`).toBe(202);
}
const phrasesOf = (botId: string) => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try { return Number((db.prepare(`SELECT count(*) AS n FROM ${forgetRows(db, "forgotten_phrases")} WHERE bot_id=?`).get(botId) as { n: number }).n); }
  finally { db.close(); }
};

beforeEach(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `if (input.environment.FAKE_LATE_MEMORY_MCP === "1") { void (async () => {
    const env = turn.integrations?.memory?.env;
    if (!env) throw Error('fixture memory mount missing');
    const step = JSON.parse(saveFs.readFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(PLAN)}), 'utf8'));
    const response = await fetch(new URL(step.route, env.MURAGE_HARNESS_URL), {
      method: 'POST', headers: {'content-type':'application/json', authorization:'Bearer ' + saveSecret('MURAGE_MEMORY_TOKEN', env)}, body: JSON.stringify(step.body)
    });
    const result = await response.json().catch(() => null);
    saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(RESULT)}), JSON.stringify({status:response.status, result}));
    emit({type:'item.completed',itemType:'assistant_text',origin:'engine',text:'forget HTTP ' + response.status,threadId:turn.threadId,turnId});
    active.delete(turn.threadId);
    emit({type:'turn.completed',ok:true,threadId:turn.threadId,turnId});
  })().catch(error => { saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(RESULT)}),JSON.stringify({error:String(error)})); }); return; } ${anchor}`;
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.MURAGE_MEMCORE='1';
    const fs = await import('node:fs'); const path = await import('node:path');
    const {registerHooks} = await import('node:module');
    registerHooks({load(url, context, next) {
      if (!url.split('?')[0].endsWith('/fake-late-terminal-driver.ts')) return next(url,context);
      let source = "import * as saveFs from 'node:fs'; import * as savePath from 'node:path'; import {turnSecret as saveSecret} from '../turn-credential.ts';\\n" + fs.readFileSync(new URL(url.split('?')[0]),'utf8');
      // the copy loaded as ?seen runs as the droidAgent kind (an engine Murage sees in full: its turns start with no outside mark)
      if (url.endsWith('?seen')) { if (!source.includes('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";')) throw Error('fake engine kind anchor changed'); source = source.replace('export const LATE_TERMINAL_DRIVER_KIND = "fakeLateTerminal";', 'export const LATE_TERMINAL_DRIVER_KIND = "droidAgent";'); }
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('fake engine fixture anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(${JSON.stringify(anchor)},${JSON.stringify(replacement)})};
    }});
    const {BUILT_IN_DRIVERS} = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
    const seen = await import(${JSON.stringify(new URL("./testing/fake-late-terminal-driver.ts", import.meta.url).href + "?seen")});
    BUILT_IN_DRIVERS.splice(BUILT_IN_DRIVERS.findIndex(driver => driver.driverKind === 'droidAgent'), 1, seen.makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const cfg = JSON.parse(fs.readFileSync(file,'utf8'));
    // a words forget stops the asking turn first on the base: this engine proves its close
    // A control retry finishes normally, without touching the tool bot’s Forget plan.
    cfg.instances.stampsender = {driver:"droidAgent"};
    cfg.instances.stamptool = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const secret = (await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}, 180_000);
afterEach(async () => { await server?.close(); });

it("W14 SITES tool by id (noteIds): an automatic retry with the stamp read before the tool's Forget is refused after it, nothing stored", async () => {
  const tool = await newBot("Fixture Stamp Tool Id", "stamptool"), sender = await newBot("Fixture Stamp Tool Id Sender");
  const note = await call("POST", "/api/memory/action", { action: "remember", actionId: "fs-tool-id", text: "The fixture keeps teal lanterns." });
  expect(note.status, `set-up: a note ${JSON.stringify(note.body)?.slice(0, 200)}`).toBe(200);
  const before = await stamp();
  const control = await retry(sender, "control tealid-pre words", before);
  expect(control.status, `the same automatic retry before the Forget is stored ${JSON.stringify(control.body)?.slice(0, 200)}`).toBe(202);
  await idle(sender.id);
  await toolForget(tool, "Forget that I keep teal lanterns.", { noteIds: [note.body.note.noteId] });
  await expect.poll(() => existsSync(join(server.info.dataDir, RESULT)), { timeout: 30_000, message: "set-up: the engine made the call" }).toBe(true);
  expect(JSON.parse(readFileSync(join(server.info.dataDir, RESULT), "utf8")), "set-up: the tool forget answered and took the note").toMatchObject({ status: 200, result: { notes: 1 } });
  await idle(tool.id);
  const late = await retry(sender, "the tealid words again", before);
  expect({ status: late.status, kept: kept("tealid words again") }, "W14 tool by id").toEqual({ status: 409, kept: [] });
}, 180_000);

it("W14 SITES tool words: an automatic retry with the stamp read before the tool's words Forget is refused after it, nothing stored", async () => {
  const tool = await newBot("Fixture Stamp Tool Words", "stamptool"), sender = await newBot("Fixture Stamp Tool Words Sender");
  const before = await stamp();
  const control = await retry(sender, "control mauvewords-pre words", before);
  expect(control.status, `the same automatic retry before the Forget is stored ${JSON.stringify(control.body)?.slice(0, 200)}`).toBe(202);
  await idle(sender.id);
  // the words forget stops the asking turn first (memory/forget-one.ts), so the call's own answer is not read: the forget's rows are
  await toolForget(tool, "Forget the mauve kestrels.", { words: ["mauve kestrels"] });
  await expect.poll(() => phrasesOf(tool.id), { timeout: 30_000, message: "set-up: the words forget ran for the asking bot" }).toBeGreaterThan(0);
  await idle(tool.id);
  const late = await retry(sender, "the mauvewords words again", before);
  expect({ status: late.status, kept: kept("mauvewords words again") }, "W14 tool words").toEqual({ status: 409, kept: [] });
}, 180_000);
