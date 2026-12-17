// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The M15 witnesses' server (DESIGN-liveforget.md; liveforget-places-1026-api.test.ts, liveforget-sends-1026-api.test.ts). Owners: this file =
// cl-liveforget2 (MC63); the fixture launcher (scripts/control-murage.ts) and the fake ask engine (fake-ask-driver.ts) = unchanged.
// A started server with two fake ask instances ("steers": takes a message mid-turn; "waits": cannot, so a second line queues), the memory
// core on, and the live word Forget reachable in its process: the test writes ask/forget-request.json {words, reach}, the server runs the
// real forgetOne (memory/forget-one.ts) with that reach and writes ask/forget-result.json. That is the call memory/routes.ts makes for
// POST /api/internal/memory/forget {words} once its owner/outside gate passed (the gate is not under test here).
// The fake engine confirms its close on interrupt (the Forget stops first and goes on only once the close is proven), unless the test
// wrote ask/stop-hang: then the turn ends cancelled but its close is never confirmed (as typed-stop-exact-close-1026.test.ts holds it), so
// the steer the stopped turn never answered waits, marked stopped, until a restart holds it as a chip (send-store.ts recover()).
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { expect } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "./raise-level.ts";

const instrumentation = (serverDir: string) => `
    const fs=await import('node:fs');const path=await import('node:path');
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
    // the live word Forget needs the memory core (forget-one.ts MEMORY_FORGET_WORDS_NEEDS_CORE)
    process.env.MURAGE_MEMCORE='1';
    globalThis.__liveforgetHang=()=>fs.existsSync(path.join(askDir,'stop-hang'));
    const anchor=${JSON.stringify('emit({ type: "turn.completed", ok: false, stopReason: "cancelled", threadId, turnId: entry.turnId });')};
    const {registerHooks}=await import('node:module');
    registerHooks({load(url,context,next){
      if(!url.split('?')[0].endsWith('/testing/fake-ask-driver.ts'))return next(url,context);
      const source=fs.readFileSync(new URL(url.split('?')[0]),'utf8');
      if(!source.includes(anchor))throw Error('fake ask engine interrupt anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,anchor+' if (!(globalThis as any).__liveforgetHang?.()) return { closeConfirmed: true as const };')};
    }});
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "testing", "fake-ask-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.steers={driver:'fakeAsk',displayName:'Steers',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1'}};
    cfg.instances.waits={driver:'fakeAsk',displayName:'Waits',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
    const request=path.join(askDir,'forget-request.json'), result=path.join(askDir,'forget-result.json');
    setInterval(async ()=>{
      if(!fs.existsSync(request))return;
      const {words,reach}=JSON.parse(fs.readFileSync(request,'utf8'));
      fs.rmSync(request);
      const {forgetOne}=await import(${JSON.stringify(pathToFileURL(join(serverDir, "memory", "forget-one.ts")).href)});
      let reply;
      try{const body=await forgetOne(words,reach);reply={status:200,messages:body.messages,left:body.left};}
      catch(error){reply={status:error.status??500,message:String(error.message)};}
      fs.writeFileSync(result,JSON.stringify(reply));
    },20).unref();
  `;

export type Bot = { id: string; threadId: string };
export type DumpRow = { turnId: string; threadId: string; text: string; system?: string; steer?: true };
export type Chip = { queueId: string; sendId?: string; text: string; state: string; notice?: string; noticeDetail?: string; stopGen?: string; restoreGen?: string };
/** No word anywhere a person or a bot reads it. */
export const CLEAN = { bot: false, screenChat: [], screenSends: [], screenList: false, search: [200, false], export: [200, false] };

export function liveforgetFixture(serverDir: string) {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const askDir = () => join(fixture.info.dataDir, "ask");
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let parsed: any = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { text }; }
    return { status: response.status, body: parsed, text };
  };
  const authorize = async () => {
    const proof = await api("GET", "/api/desktop-secret");
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  };
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
  const busy = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id)?.busy;
  /** The chips the app shows under the composer (GET /api/bots pendingSends, as the sidebar reads them). */
  const pendingSends = async (threadId: string) => ((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[threadId] ?? []) as Chip[];
  /** Every turn and steer the engine got, as it got them (its text and system prompt). */
  const dump = (threadId: string): DumpRow[] => {
    const path = join(askDir(), "dump.jsonl");
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as DumpRow).filter(row => row.threadId === threadId) : [];
  };
  const liveTurnId = () => existsSync(join(askDir(), "live")) ? readFileSync(join(askDir(), "live"), "utf8") : null;
  const readDb = <T>(read: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { db.exec("PRAGMA busy_timeout=5000"); return read(db); } finally { db.close(); }
  };
  async function forgetWords(words: string[], bot: Bot) {
    rmSync(join(askDir(), "forget-result.json"), { force: true });
    writeFileSync(join(askDir(), "forget-request.json"), JSON.stringify({ words, reach: { botId: bot.id, threadId: bot.threadId } }));
    await expect.poll(() => existsSync(join(askDir(), "forget-result.json")), { timeout: 60_000 }).toBe(true);
    return JSON.parse(readFileSync(join(askDir(), "forget-result.json"), "utf8")) as { status: number; messages?: number; left?: string[]; message?: string };
  }
  async function newBot(name: string, instanceId = "waits"): Promise<Bot> {
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "ask-1" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as Bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await raiseLevel((method, path, body) => api(method, path, body), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    return bot;
  }
  const say = (bot: Bot, text: string, sendId: string, extra: Record<string, unknown> = {}) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId, ...extra });
  async function turnDone(bot: Bot, before: number) {
    await expect.poll(() => dump(bot.threadId).length, { timeout: 30_000 }).toBeGreaterThan(before);
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
  }
  /** A turn of `bot` that stays live until the test releases it (the fake engine's hold file). */
  async function holdTurn(bot: Bot, text: string, sendId: string) {
    for (const file of ["hold", "live", "release"]) rmSync(join(askDir(), file), { force: true });
    writeFileSync(join(askDir(), "hold"), "");
    expect((await say(bot, text, sendId)).status).toBe(202);
    await expect.poll(liveTurnId, { timeout: 15_000 }).not.toBeNull();
  }
  /** Every surface a word can reach, for one chat. The bot: every turn and steer the engine got after `turnsBefore`. */
  async function surfaces(word: string, bot: Bot, turnsBefore: number) {
    const rows = await messages(bot.threadId);
    const exported = await api("GET", `/api/threads/${bot.threadId}/export?format=json`);
    const search = await api("GET", `/api/search?q=${encodeURIComponent(word)}`);
    const later = dump(bot.threadId).slice(turnsBefore);
    return {
      bot: later.some(row => row.text.includes(word) || (row.system ?? "").includes(word)),
      screenChat: rows.filter(row => JSON.stringify(row).includes(word)).map(row => `${row.role}:${row.kind}`),
      screenSends: (await pendingSends(bot.threadId)).filter(item => item.text.includes(word)).map(item => item.state),
      screenList: (({ pendingSends: _sends, ...rest }) => JSON.stringify(rest).includes(word))((await api("GET", "/api/bots?messages=0")).body),
      search: [search.status, search.text.includes(word)],
      export: [exported.status, exported.text.includes(word)],
    };
  }
  /** Where in the export text the word still is (logged only). */
  async function exportHits(word: string, bot: Bot) {
    const text = (await api("GET", `/api/threads/${bot.threadId}/export?format=json`)).text, out: string[] = [];
    for (let at = text.indexOf(word); at >= 0 && out.length < 4; at = text.indexOf(word, at + 1)) out.push(text.slice(Math.max(0, at - 160), at + 60));
    return out;
  }
  /** The tables of messages.db with a row that holds `word` (a backup copies messages.db whole; read with the server stopped). */
  const tablesWith = (word: string) => readDb(db => {
    const names = (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map(row => row.name);
    return names.filter(name => { try { return (db.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).some(row => JSON.stringify(row).includes(word)); } catch { return false; } });
  });
  /** The files of the data folder whose bytes hold `word` (the fake engine's folder aside). */
  const filesWith = (word: string) => {
    const dir = fixture.info.dataDir, out: string[] = [];
    const walk = (at: string) => { for (const entry of readdirSync(at, { withFileTypes: true })) {
      const file = join(at, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "ask") walk(file); }
      else if (entry.isFile() && statSync(file).size < 200_000_000 && readFileSync(file).includes(Buffer.from(word))) out.push(file.slice(dir.length + 1));
    } };
    walk(dir); return out.sort();
  };
  return {
    get fixture() { return fixture; },
    async start() {
      fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation(serverDir) });
      mkdirSync(askDir(), { recursive: true });
      await authorize();
    },
    async close() { await fixture?.close(); },
    async restart() { await fixture.restart(); await authorize(); },
    askDir, api, messages, busy, pendingSends, dump, liveTurnId, readDb, forgetWords, newBot, say, turnDone, holdTurn, surfaces, exportHits, tablesWith, filesWith,
  };
}
