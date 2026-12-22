// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.26 H211 (b2), _small/DESIGN-H211-AUTORETRY-1026.md rev 5, file S row W14 NULL-WHILE-HELD for the Forget TOOL (owners: this witness and the
// fix = q1026-forgetresend; the design = q1026-h211-design; rulings = MAIN; OPEN NO-OWNER none). Made-up words only.
// Entry: the shipped send route of a started server with the memory core on. The owner says one line in a bot's own chat; that turn's fake
// engine calls POST /api/internal/memory/forget ONCE with the turn's own memory credential (memory/routes.ts memoryAgentRoute, S4 tool wrapper).
// While that words Forget is held at A2 (its wait for an admitted automatic retry), the page's GET /api/forget-stamp answers null; once the
// Forget ends it answers a new value. On the base, which has no GET, the held read answers 404 (RED by behaviour).
// Its own file (own server): after the tool turns of forget-stamp-tool-1026-api.test.ts the shared working folder holds a download entry, so a
// later tool turn starts marked (turn-start:cwd) and its Forget is refused MEMORY_FORGET_OUTSIDE_TURN before it can be held.
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { forgetRows } from "./memory/forgotten-phrases.ts";
import { raiseLevel } from "./testing/raise-level.ts";

/** The base answers no stamp route. */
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
/** The stamp row of messages.db as stored (memory/forget-stamp.ts S1 key; the base has no such module and no row). */
const FORGET_STAMP_KEY = "forget_stamp_1026:";
const storedStamp = (): string | null => {
  const db = new DatabaseSync(join(server.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT name FROM transcript_index_state WHERE substr(name,1,?)=?").get(FORGET_STAMP_KEY.length, FORGET_STAMP_KEY) as { name: string } | undefined;
    return row ? JSON.parse(row.name.slice(FORGET_STAMP_KEY.length))[0] : null;
  } catch { return null; } finally { db.close(); }
};
type Bot = { id: string; threadId: string };
async function newBot(name: string, instanceId?: string): Promise<Bot> {
  const made = await call("POST", "/api/bots", instanceId ? { name, modelSelection: { instanceId, model: "late-1" } } : { name });
  expect(made.status, `set-up: bot ${JSON.stringify(made.body)}`).toBe(201);
  if (instanceId) expect((await raiseLevel(call, made.body.bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  return made.body.bot;
}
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

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const replacement = `void (async () => {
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
  })().catch(error => { saveFs.writeFileSync(savePath.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(RESULT)}),JSON.stringify({error:String(error)})); }); return;`;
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
    cfg.instances.stamptool = {driver:'droidAgent',environment:{FAKE_LATE_MEMORY_MCP:'1',FAKE_LATE_STOP_PROOF:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const secret = (await (await fetch(`${server.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}, 180_000);
afterAll(async () => { await server?.close(); });

// W14 NULL-WHILE-HELD hold point (r115): since fix/1026-final 1418fac58c a words Forget no longer stops the asking turn (memory/forget-one.ts
// answers stopped:[]), so the Forget is held where it now waits: A2, its wait for an admitted automatic retry (memory/forget-stamp.ts
// withForgetStamp -> admittedDrained). The retry is admitted with only the first byte of its body sent (as W5d INSIDE); the tool's Forget then
// writes its new stamp and waits for it. The held read is taken once that new stamp is in messages.db and before the tool's call has answered.
it("W14 NULL-WHILE-HELD: while the tool's words Forget waits for an admitted automatic retry, the page's stamp read answers null; after it, a new value", async () => {
  const tool = await newBot("Fixture Stamp Tool Held", "stamptool"), sender = await newBot("Fixture Stamp Tool Held Sender");
  const before = await stamp();
  const body = JSON.stringify({ text: "the held sender words", threadId: sender.threadId, sendId: randomUUID() });
  const retrying = httpRequest(`${server.info.url}/api/bots/${sender.id}/messages?autoRetry=${encodeURIComponent(before)}`, {
    method: "POST", headers: { ...desktop, "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
  });
  const retried = new Promise<number>((resolve, reject) => {
    retrying.on("response", (response) => { response.resume(); response.on("end", () => resolve(response.statusCode ?? 0)); });
    retrying.on("error", reject);
  });
  let open = true;
  try {
    retrying.write(body.slice(0, 1));
    retrying.flushHeaders();
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await toolForget(tool, "Forget the russet plovers.", { words: ["russet plovers"] });
    // the Forget is in flight once its new stamp is stored; the base stores none, and its call answers at once
    for (const end = Date.now() + 30_000; storedStamp() === before && !existsSync(join(server.info.dataDir, RESULT));) {
      if (Date.now() > end) throw Error("set-up: the tool's Forget neither wrote its stamp nor answered");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const held = await call("GET", "/api/forget-stamp");
    if (held.status !== 404) expect(existsSync(join(server.info.dataDir, RESULT)), "set-up: the tool's Forget is still waiting for the retry at the held read").toBe(false);
    retrying.end(body.slice(1)); open = false;
    expect(await retried, "set-up: the admitted retry is stored once its body arrives").toBe(202);
    await expect.poll(() => existsSync(join(server.info.dataDir, RESULT)), { timeout: 45_000, message: "set-up: the tool's call answered once released" }).toBe(true);
    const answer = readFileSync(join(server.info.dataDir, RESULT), "utf8");
    expect(phrasesOf(tool.id), `set-up: the words forget ran once released (the call: ${answer.slice(0, 300)})`).toBeGreaterThan(0);
    await idle(tool.id);
    const after = await call("GET", "/api/forget-stamp");
    expect({ held: [held.status, held.body?.stamp], after: after.status === 200 && typeof after.body?.stamp === "string" && after.body.stamp !== before }, "W14 NULL-WHILE-HELD")
      .toEqual({ held: [200, null], after: true });
  } finally { if (open) retrying.destroy(); }
}, 180_000);
