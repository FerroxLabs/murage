// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FORGET RACE, THE SERVER (MC63 cl-fencerace1; REVIEW-FENCECOPY1-OPUS-1216 "Race" row, MAIN-RULING 19:00Z: a privacy priority). Owners: this
// witness and the marker's re-check (send-store.ts markDispatched, its two callers in index.ts admitDirectSend) = MC63 (cl-fencerace1); the
// launcher (scripts/control-murage.ts) and the fake Claude CLI = unchanged; the word Forget = q1025-memraw-forget. OPEN NO-OWNER: none.
// The owner's line typed into a running Claude turn is admitted (index.ts admitDirectSend): its row and quote are re-read, then the Claude
// steer path awaits the S2 import (`await import("./drivers/claude-s2-pending.ts")`), then marks the row dispatched with no re-check and
// sends the words it read before the await (a steer, or after a refused steer a start of its own). The test makes that await long, ONLY in
// this test's server (a load hook puts a wait in front of the import on the Claude path, as a slow import would): while the send is parked
// there the real word Forget (memory/forget-one.ts forgetOne, the call memory/routes.ts makes) runs to its commit, then the send goes on.
// The fake engine logs every line it reads on stdin (FAKE_CLAUDE_INPUT_LOG): it must never read the word.
//   RACE-SRV  a Forget that commits while the send waits at the import: the engine reads no word (in that turn or the chat's next one), the
//             transcript holds no word, the send's chip is held with the rewritten words. On 9cd20b1c52 (and on the mutant that drops the
//             marker's re-check) the marker clears the hold (the row reads dispatched, its chip "sending" for good), the start writes the
//             line back into the chat with the word, its turn then fails stale_action (the Forget rewrote the receipt's fingerprint), and
//             the chat's NEXT turn hands that line to the engine in its history: the engine reads the word.
//   RACE-SRV-NOID the same for a send the app gave no sendId (the route mints one, "srv-..."): the same outcome on both sides.
//   CONTROL   the same send with no Forget steers into the running turn through the same parked point (the hook is on the path).
// Made-up words only.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const WORD = "Pellicorvane";
const MARK = "[forgotten]";
const posixOnly = describe.skipIf(process.platform === "win32");
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const instrumentation = `
    const fs=await import('node:fs');const path=await import('node:path');
    const dataDir=process.env.MURAGE_DATA_DIR;const dir=path.join(dataDir,'race');fs.mkdirSync(dir,{recursive:true});
    // the live word Forget needs the memory core (forget-one.ts MEMORY_FORGET_WORDS_NEEDS_CORE)
    process.env.MURAGE_MEMCORE='1';
    // the window: a send on the Claude steer path waits here, in front of its S2 import, while race/window-hold names a Forget; the real
    // forgetOne runs to its end inside the wait (race/window-forget.json), then the send goes on with the words it read before
    globalThis.__fenceRaceWindow=async()=>{
      fs.writeFileSync(path.join(dir,'window-passed'),String(Number(fs.existsSync(path.join(dir,'window-passed'))?fs.readFileSync(path.join(dir,'window-passed'),'utf8'):0)+1));
      const hold=path.join(dir,'window-hold');if(!fs.existsSync(hold))return;
      const {words,botId,threadId}=JSON.parse(fs.readFileSync(hold,'utf8'));fs.rmSync(hold);
      const {forgetOne}=await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "memory", "forget-one.ts")).href)});
      let reply;
      try{const body=await forgetOne(words,{botId,threadId});reply={status:200,messages:body.messages};}
      catch(error){reply={status:error.status??500,message:String(error.message)};}
      fs.writeFileSync(path.join(dir,'window-forget.json'),JSON.stringify(reply));
    };
    const anchor=${JSON.stringify('const s2Input = instance?.driverKind === "claudeAgent"')};
    const {registerHooks}=await import('node:module');
    registerHooks({load(url,context,next){
      if(url.split('?')[0]!==${JSON.stringify(pathToFileURL(join(SERVER_DIR, "index.ts")).href)})return next(url,context);
      const source=fs.readFileSync(new URL(url.split('?')[0]),'utf8');
      if(source.split(anchor).length!==2)throw Error('fencerace S2 import anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,'if (instance?.driverKind === "claudeAgent") await (globalThis as any).__fenceRaceWindow?.(); '+anchor)};
    }});
    const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.racer={driver:'claudeAgent',displayName:'Race fixture',config:cfg.instances.verification.config,environment:{
      FAKE_CLAUDE_MODE:'slow',FAKE_CLAUDE_REPLY_GATE:path.join(dir,'reply-gate'),FAKE_CLAUDE_DUMP_LOG:path.join(dir,'turns.jsonl'),FAKE_CLAUDE_INPUT_LOG:path.join(dir,'input.jsonl')}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  `;

posixOnly("FORGET RACE: a Forget that commits between the send's read and its dispatch marker", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string> = {};
  const at = (name: string) => join(fixture.info.dataDir, "race", name);
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text();
    let parsed: any = {};
    try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { text }; }
    return { status: response.status, body: parsed, text };
  };
  const lines = (name: string) => existsSync(at(name)) ? readFileSync(at(name), "utf8").split("\n").filter(Boolean) : [];
  const botOf = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === id);
  const readDb = <T>(read: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { db.exec("PRAGMA busy_timeout=5000"); return read(db); } finally { db.close(); }
  };
  const passed = () => existsSync(at("window-passed")) ? Number(readFileSync(at("window-passed"), "utf8")) : 0;

  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
    const proof = await api("GET", "/api/desktop-secret");
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  /** A bot on the racer engine with a Claude turn running (slow mode: it waits for race/reply-gate, a line typed now steers into it). */
  async function running(name: string, first: string) {
    rmSync(at("reply-gate"), { force: true });
    const modelSelection = { instanceId: "racer", model: "claude-sonnet-5" };
    const created = await api("POST", "/api/bots", { name, modelSelection });
    expect(created.status, created.text).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: first })).status).toBe(202);
    await expect.poll(async () => {
      const now = await botOf(bot.id);
      return now?.busy === true && lines("turns.jsonl").some(line => line.includes(first))
        && (now.messages ?? []).some((m: any) => m.kind === "activity" && m.tool?.name === "Bash" && m.tool.ok === true);
    }, { timeout: 30_000, interval: 150 }).toBe(true);
    return bot;
  }
  async function idle(bot: { id: string }) {
    writeFileSync(at("reply-gate"), "reply");
    await expect.poll(async () => (await botOf(bot.id))?.busy, { timeout: 30_000, interval: 150 }).toBe(false);
    await sleep(2_000);
  }

  it("CONTROL the same send with no Forget steers into the running turn, through the parked point", async () => {
    const bot = await running("Race control", "Start the long tide table");
    const before = passed();
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Also add the harbour lights", sendId: "fence-race-control" });
    await idle(bot);
    console.info("FENCERACE-CONTROL", JSON.stringify({ sent: sent.body, passed: passed() - before }));
    expect({ status: sent.status, steered: sent.body?.steered === true, passed: passed() - before, read: lines("input.jsonl").some(line => line.includes("harbour lights")) })
      .toEqual({ status: 202, steered: true, passed: 1, read: true });
  }, 180_000);

  /** The race; `sendId` undefined: an app that sends none (the route mints the receipt's id). */
  async function race(name: string, phrase: string, sendId: string | undefined) {
    const bot = await running(name, `Start the long ${name.toLowerCase()} list`);
    const line = `Please tell ${WORD} ${phrase}`;
    const inputBefore = lines("input.jsonl").length;
    rmSync(at("window-forget.json"), { force: true });
    writeFileSync(at("window-hold"), JSON.stringify({ words: [WORD], botId: bot.id, threadId: bot.threadId }));
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: line, ...sendId ? { sendId } : {} });
    await expect.poll(() => existsSync(at("window-forget.json")), { timeout: 60_000 }).toBe(true);
    const forgot = JSON.parse(readFileSync(at("window-forget.json"), "utf8"));
    await idle(bot);
    await sleep(3_000);
    const transcript = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[];
    const chips = ((await api("GET", "/api/bots?messages=0")).body.pendingSends?.[bot.threadId] ?? []) as Array<{ text: string; state: string; noticeDetail?: string }>;
    const row = readDb(db => db.prepare("SELECT status, dispatched, text FROM owner_sends WHERE thread_id=? AND text LIKE ?").all(bot.threadId, `%${phrase}%`));
    // the chat's next turn (a clean line): a line the race wrote back with the word is that turn's history
    rmSync(at("reply-gate"), { force: true });
    const next = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Next list the west docks for ${name}` });
    await expect.poll(() => lines("turns.jsonl").some(entry => entry.includes(`west docks for ${name}`)), { timeout: 30_000, interval: 150 }).toBe(true).catch(() => undefined);
    await idle(bot);
    const read = lines("input.jsonl").slice(inputBefore).filter(entry => entry.includes(WORD)).map(entry => entry.slice(0, 160));
    const log = existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath, "utf8").split("\n").filter(entry => /steer|forget|send|turn/i.test(entry)).slice(-12) : [];
    console.info(`FENCERACE-SRV ${name}`, JSON.stringify({ sent: sent.body, forgot, row, next: [next.status, next.body?.steered ?? next.body?.queued ?? null],
      read, chips, inputs: lines("input.jsonl").slice(inputBefore).map(entry => entry.slice(0, 200)), log }));
    expect({ forgot: forgot.status, entered: !existsSync(at("window-hold")), next: next.status }, "setup: the Forget committed inside the window").toEqual({ forgot: 200, entered: true, next: 202 });
    expect({
      engineRead: read,
      transcript: transcript.filter(entry => JSON.stringify(entry).includes(WORD)).map(entry => `${entry.role}:${entry.kind}`),
      chips: chips.filter(chip => chip.text.includes(phrase)).map(chip => [chip.state, chip.text, chip.noticeDetail]),
    }).toEqual({ engineRead: [], transcript: [], chips: [["refused", `Please tell ${MARK} ${phrase}`, "forgotten"]] });
  }

  it("RACE-SRV a Forget that commits while the send waits at the S2 import: the engine never reads the word, and the send is held", async () => {
    await race("Race receipt", "about the north ferry", "fence-race-forget");
  }, 240_000);
  it("RACE-SRV-NOID the same race for a send the app gave no sendId: the engine never reads the word, and the send is held", async () => {
    await race("Race plain", "about the south ferry", undefined);
  }, 240_000);
});
