// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-chatrecall: a fresh direct session gets only the newest lines of a long chat (turn-context.ts omittedNotice). The bot is told in
// its turn that the earlier lines are saved and how to find them, and the lookup it is pointed to finds a fact said 400 lines back.
// Through the real server, the owner's real send route and the fake Claude CLI: the turn text is what the engine received, and the
// search is the harness's own thread_search route called with that turn's memory capability, as the engine's memory proxy would.
//
// Needs a POSIX host (the fake CLI is a shebang script).
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { VerificationServer } from "../scripts/control-murage.ts";
import { launchMemoryVerificationServer as launchVerificationServer } from "./testing/memory-verification-fixture.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { MEMORY_REFERENCE_CLOSE, MEMORY_REFERENCE_OPEN } from "../shared/memory.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const FACT_WORD = "ORCHIDKEY";
const FACT = `Remember this: the spare boat key is under the blue ${FACT_WORD} pot by the shed.`;
/** 200 owner lines and 200 replies after the fact: 400 lines back, past every direct replay window (DIRECT_REPLAY_LINES_MAX 320). */
const FILLER_TURNS = 200;

// a second engine instance (same fake CLI): switching to it starts a fresh session, which is replayed only the newest lines
const instrumentation = `
  const fs=await import('node:fs');const path=await import('node:path');
  const cfgFile=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(cfgFile,'utf8'));
  cfg.instances.second={...cfg.instances.verification};
  fs.writeFileSync(cfgFile,JSON.stringify(cfg));
  process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let parsed: any = null; try { parsed = JSON.parse(text); } catch { /* not JSON */ }
  return { status: response.status, body: parsed, text };
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(check: () => unknown | Promise<unknown>, what: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await check())) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(40); }
}
type Dump = { pid: number; prompt: unknown; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };
async function dumpWith(tag: string): Promise<Dump> {
  let dump: Dump | undefined;
  await waitUntil(() => { try { const text = readFileSync(fixture.fixtureDumpPath, "utf8"); if (!text.includes(tag)) return false; dump = withTurnSecrets(JSON.parse(text)); return true; } catch { return false; } }, `the engine to receive ${tag}`);
  return dump!;
}
interface Bot { id: string; threadId: string }
const isIdle = async (bot: Bot) => (await call("GET", "/api/bots")).body.bots.find((entry: any) => entry.id === bot.id)?.busy === false;
let sequence = 0;
async function send(bot: Bot, text: string) {
  const tag = `CRTAG_${++sequence}`;
  rmSync(fixture.fixtureDumpPath, { force: true });
  const sent = await call("POST", `/api/bots/${bot.id}/messages`, { text: `${text} ${tag}`, threadId: bot.threadId });
  expect(sent.status, sent.text).toBe(202);
  return tag;
}

posixOnly("q1024-chatrecall: a long direct chat on a fresh session", () => {
  let bot: Bot;
  beforeAll(async () => {
    fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await call("GET", "/api/desktop-secret")).body.secret };
    const instance = (await call("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "verification");
    const modelSelection = { instanceId: "verification", model: instance.models.options[0].id };
    const created = await call("POST", "/api/bots", { name: "long chat", modelSelection, requireAvailableModel: true });
    expect(created.status, created.text).toBe(201);
    bot = created.body.bot;
    expect((await call("PATCH", `/api/bots/${bot.id}`, { modelSelection, computer: "off" })).status).toBe(200);
    // the fact, then 400 lines of ordinary chat after it, each line a real owner turn and its reply
    for (const text of [FACT, ...Array.from({ length: FILLER_TURNS }, (_, index) => `filler line ${index} about the weather`)]) {
      const tag = await send(bot, text);
      await dumpWith(tag);
      await waitUntil(() => isIdle(bot), "the turn to settle");
    }
  }, 900_000);
  afterAll(async () => { await fixture?.close(); });

  it("the fresh session is told the earlier lines are saved and how to find them, and thread_search finds the fact said 400 lines back", async () => {
    // a different engine instance: the next turn starts a fresh native session, replayed from Murage's transcript
    const instance = (await call("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "second");
    expect((await call("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "second", model: instance.models.options[0].id } })).status).toBe(200);
    const question = "Where is the spare boat key?";
    const tag = await send(bot, `Hold on. __fixture_hold_authority__ ${question}`);
    const held = await dumpWith(tag);
    const prompt = (held.prompt as { message?: { content?: unknown } }).message?.content as string;
    expect(typeof prompt).toBe("string");
    // The replay is the chat's tail. The owner's remembered context is a separate, sourced block.
    const [replayPrefix, memoryAndReplay, extra] = prompt.split(MEMORY_REFERENCE_OPEN);
    expect(extra).toBeUndefined();
    let replay = replayPrefix;
    if (memoryAndReplay !== undefined) {
      const [reference, replaySuffix, extraClose] = memoryAndReplay.split(MEMORY_REFERENCE_CLOSE);
      expect(replaySuffix).toBeDefined();
      expect(extraClose).toBeUndefined();
      expect(reference.split("\n").filter(line => line.includes(FACT_WORD))).toEqual([
        expect.stringMatching(/^- m\d+ \(the owner said; source\) /),
      ]);
      replay += replaySuffix;
    }
    expect(replay).not.toContain(FACT_WORD);
    expect(replay).toContain(`filler line ${FILLER_TURNS - 1} about the weather`);
    expect(prompt).toMatch(/earlier lines? of this conversation (?:is|are) not shown|Earlier lines of this conversation are not shown/);
    // The bot's side, played by the test as a bot that looks back only the way its turn tells it to: the tool the turn names for
    // "something said earlier in this chat", called through the memory proxy's route for that tool (memory-proxy.ts paths) with this
    // turn's own capability and the words of the owner's question (never the answer). A turn that names no such lookup leaves the bot with nothing.
    const env = Object.values(held.mcpConfig?.mcpServers ?? {}).map((server) => server.env).find((entry) => entry?.MURAGE_MEMORY_TOKEN);
    expect(env, "the turn was given the memory mount").toBeTruthy();
    const named = /said earlier in this chat, call (\w+) with/.exec(prompt.replace(/\n/g, " "))?.[1];
    const route = named === undefined ? undefined : ({ thread_search: "thread-search", thread_list: "thread-list", thread_read: "thread-read", memory_search: "search", memory_get: "get" } as Record<string, string>)[named];
    let recovered = "";
    if (route) {
      const response = await fetch(`${env!.MURAGE_HARNESS_URL}/api/internal/memory/${route}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env!.MURAGE_MEMORY_TOKEN}` }, body: JSON.stringify({ query: /^Where is the (.+)\?$/.exec(question)![1] }) });
      const body = await response.json().catch(() => null) as { hits?: Array<{ threadId?: string; snippet?: string; text?: string }> } | null;
      recovered = (body?.hits ?? []).filter((hit) => hit.threadId === undefined || hit.threadId === bot.threadId).map((hit) => hit.snippet ?? hit.text ?? "").join("\n");
    }
    // W1: following its turn, the fresh bot gets back the fact said 400 lines earlier in this chat
    expect(recovered, `lookup named by the turn: ${named ?? "none"}`).toContain(FACT_WORD);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(held.pid)), "finish");
    await waitUntil(() => isIdle(bot), "the held turn to settle", 60_000);
  }, 180_000);
});
