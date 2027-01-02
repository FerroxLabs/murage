// One chat keeps one engine: the REAL Fuigo (FUIGO_REAL_ENGINE_BINARY) on a booted server, owner messages over HTTP, a loopback model
// that calls one teammates, one memory and one browser tool in every message. Each engine start is counted by the launcher script with
// its process id (exec, so the id is Fuigo's own). FUIGO_REAL_ENGINE_REQUIRED=1 turns a missing binary into a failure.
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { AGENT_BROWSER_VERSION } from "./browser-engine-release.ts";
import { pidAlive } from "./procs.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const REAL = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
const TRACE = process.env.KEPT_ENGINE_TRACE ?? "";
type Level = "ask" | "auto" | "full" | "no-limits";
type Message = { role: string; content?: unknown; tool_call_id?: string };
/** One tool per group; the engine offers them behind its own search_tool and use_tool, and names the memory group anew per message. */
const GROUPS = ["list_bots", "memory_search", "agent_browser_snapshot"];

describe.runIf((process.platform === "linux") && (Boolean(REAL) || process.env.FUIGO_REAL_ENGINE_REQUIRED === "1"))("one chat keeps one real Fuigo", () => {
  let fixture: VerificationServer;
  let headers: Record<string, string> = {};
  let plan: string[] = [], calls = 0, hold = false, onModelCall: (() => void) | undefined;
  const answers: Array<{ text: string; results: string[] }> = [];
  const model = createServer(async (req, res) => {
    if (req.method === "GET") { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { messages?: Message[]; tools?: Array<{ function?: { name?: string } }> };
    const messages = body.messages ?? [];
    const turn = messages.slice(messages.map(m => m.role).lastIndexOf("user") + 1).filter(m => m.role === "tool");
    const named = (tool: string) => turn.map(m => new RegExp(`[\\w-]+__${tool}\\b`).exec(JSON.stringify(m.content))?.[0]).find(Boolean);
    const own = turn.slice(1); // the first result is the search that names the tools
    const offered = (body.tools ?? []).map(t => t.function?.name ?? "");
    if (TRACE) appendFileSync(TRACE, JSON.stringify({ offered, own: turn.map(m => String(JSON.stringify(m.content)).slice(0, 1500)), user: JSON.stringify(messages.at(-1)).slice(0, 200) }) + "\n");
    if (offered.length) onModelCall?.();
    if (hold && offered.length) { calls++; return; } // never answered: the owner presses Stop
    const wanted = offered.length ? plan[own.length] : undefined;
    const call = !wanted ? undefined : !turn.length ? { name: "search_tool", arguments: JSON.stringify({ query: plan.join(" "), limit: 200 }) }
      : { name: "use_tool", arguments: JSON.stringify({ tool_name: named(wanted) ?? (wanted === "agent_browser_snapshot" ? "browser__agent_browser_snapshot" : wanted), tool_input: wanted === "memory_search" ? { query: "fixture" } : {} }) };
    const base = { id: "chatcmpl-fixture", created: 0, model: "fixture-model", object: "chat.completion.chunk" };
    res.setHeader("content-type", "text/event-stream");
    const message = call
      ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: call }] }
      : { role: "assistant", content: "KEPT_FIXTURE_OK" };
    if (!call && offered.length) answers.push({ text: "KEPT_FIXTURE_OK", results: own.map(m => JSON.stringify(m.content)) });
    for (const [delta, finish_reason] of [[message, null], [{}, call ? "tool_calls" : "stop"]]) res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as any };
  };
  const starts = () => { const file = join(fixture.info.dataDir, "starts.log"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number) : []; };
  const serverLog = () => readFileSync(fixture.info.logPath, "utf8").split("\n");
  const poolLines = (from: number) => serverLog().slice(from).filter(line => /^acp (close|dispatch|pool-refused)|^warm pool /.test(line)).join("\n");
  const botNow = async (id: string) => (await api("GET", "/api/bots")).body.bots.find((b: any) => b.id === id);

  beforeAll(async () => {
    expect(REAL, "FUIGO_REAL_ENGINE_BINARY (the real Fuigo) is required").toBeTruthy();
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    const port = (model.address() as { port: number }).port;
    const toml = ['[model."fixture-model"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${port}/v1"`, 'name = "Offline fixture"', 'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', ""].join("\n");
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
import { registerHooks } from 'node:module';
process.env.NODE_ENV = 'test'; delete process.env.MURAGE_ACP_POOL;
const fs = await import('node:fs'); const path = await import('node:path');
const dataDir = process.env.MURAGE_DATA_DIR;
const binary = path.join(dataDir, 'fake-agent-browser');
fs.writeFileSync(binary, ['#!/bin/sh', 'echo "agent-browser ${AGENT_BROWSER_VERSION}"', ''].join('\\n'), { mode: 0o755 });
process.env.MURAGE_AGENT_BROWSER_PATH = binary;
const engine = path.join(dataDir, 'fuigo');
fs.writeFileSync(engine, '#!/bin/sh\\ncase "$*" in *stdio*) echo "$$" >> ' + path.join(dataDir, 'starts.log') + '; echo "$MURAGE_WIPE_GUARD" >> ' + path.join(dataDir, 'guards.log') + ' ;; esac\\nexec ' + ${JSON.stringify(TRACE ? `env WIRE_LOG=${TRACE}.wire ${process.execPath} ${process.cwd()}/server/testing/fuigo-real-frametap.cjs ${REAL}` : REAL)} + ' "$@"\\n', { mode: 0o755 });
const home = path.join(dataDir, 'engine-home');
fs.mkdirSync(path.join(home, '.fuigo'), { recursive: true });
fs.writeFileSync(path.join(home, '.fuigo', 'config.toml'), ${JSON.stringify(toml)});
const file = path.join(dataDir, 'config.json'); const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
if (cfg.features) { delete cfg.features.warmAcpReuse; delete cfg.features.warmS2r; }
cfg.instances.fuigoReal = { driver: 'fuigoAgent', displayName: 'Fuigo', config: { cli: engine },
  environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: path.join(home, '.fuigo'), FUIGO_API_KEY: 'sk-flux-' + 'fixture-only', FIXTURE_MODEL_KEY: 'fixture-only' } };
fs.writeFileSync(file, JSON.stringify(cfg));
registerHooks({ load(url, context, nextLoad) {
  if (url.endsWith('/browser-native-relay.ts')) return { format: 'module', shortCircuit: true, source: \`
    export function createNativeBrowser() { return {
      request: async (method) => method === 'tools/list' ? { tools: [{ name: 'agent_browser_snapshot', description: 'Read the page', inputSchema: { type: 'object', properties: {} } }] } : { content: [{ type: 'text', text: 'Fixture page' }] },
      protected: async () => false, resetStream() {}, input() {}, command: async () => '', connect: async () => 'fixture-stream', close: async () => {},
    }; }
  \` };
  if (url.endsWith('/browser-engine.ts')) {
    const source = fs.readFileSync(new URL(url), 'utf8');
    return { format: 'module-typescript', shortCircuit: true, source: source.replace('export function agentBrowserIntegration(', 'function unusedRealAgentBrowserIntegration(')
      + String.fromCharCode(10) + 'export function agentBrowserIntegration(input) { return { command: input.binaryPath, args: [], env: { HOME: input.dataDir, AGENT_BROWSER_SESSION: input.session, AGENT_BROWSER_SOCKET_DIR: input.dataDir } }; }' };
  }
  return nextLoad(url, context);
} });
` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  }, 120_000);
  afterAll(async () => { if (TRACE && fixture) cpSync(fixture.info.logPath, `${TRACE}.server`); if (TRACE && fixture) cpSync(fixture.info.dataDir, `${TRACE}.data`, { recursive: true, filter: path => /\.(ndjson|log)$/.test(path) || statSync(path).isDirectory() }); await fixture?.close(); model.closeAllConnections(); model.close(); });

  async function makeBot(level: Level, name: string) {
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "fuigoReal", model: "fixture-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", composio: false })).status).toBe(200);
    await setLevel(bot.id, level);
    return bot as { id: string; threadId: string };
  }
  async function setLevel(id: string, level: Level) {
    const answer = level === "full" || level === "no-limits"
      ? await raiseLevel(api, id, { autoApprove: true, fullAccess: true, noLimits: level === "no-limits", ...(level === "no-limits" ? { acknowledgeNoLimits: true } : { acknowledgeFullAccess: true }) })
      : await api("PATCH", `/api/bots/${id}`, { autoApprove: level === "auto", fullAccess: false, noLimits: false });
    expect(answer.status, JSON.stringify(answer.body)).toBe(200);
  }
  /** One owner message, sent and answered; what the engine did for it. */
  async function say(bot: { id: string; threadId: string }, text: string) {
    const cards: string[] = [];
    const before = starts().length, from = serverLog().length - 1, answered = answers.length;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBe(202);
    const busy = async () => {
      const now = await botNow(bot.id);
      const shown = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages ?? [];
      const card = fixtureMessageEvidence(join(fixture.info.dataDir, "messages.db"), shown).find(m => m.card?.requestId && m.card.answered === undefined)?.card;
      if (card) { cards.push(card.tool ?? card.question ?? "card"); await api("POST", `/api/bots/${bot.id}/respond`, fixtureDisplayReply(join(fixture.info.dataDir, "messages.db"), { requestId: card.requestId, behavior: "allow", threadId: bot.threadId })); }
      return now.tasks.find((t: any) => t.threadId === bot.threadId)?.busy;
    };
    await expect.poll(async () => [await busy(), answers.length > answered], { timeout: 90_000, interval: 250 }).toEqual([false, true]);
    const started = starts().slice(before);
    return { started: started.length, pid: starts().at(-1)!, tools: answers.at(-1)!.results, cards, log: poolLines(from) };
  }

  it.each(["ask", "auto", "full", "no-limits"] as const)("three messages at %s run on one engine and every tool answers", async level => {
    plan = GROUPS;
    const bot = await makeBot(level, `Kept ${level}`);
    const turns = [];
    for (const text of ["first message", "second message", "third message"]) turns.push(await say(bot, text));
    const log = turns.map((turn, i) => `message ${i + 1}: ${turn.log}\n${turn.tools.join("\n").slice(0, 600)}`).join("\n");
    expect(turns.map(turn => turn.started), log).toEqual([1, 0, 0]);
    expect(new Set(turns.map(turn => turn.pid)).size, log).toBe(1);
    expect(pidAlive(turns[2]!.pid), "the engine waits for the next message").toBe(true);
    for (const turn of turns) { expect(turn.tools, log).toHaveLength(3); expect(turn.tools[2], log).toContain("Fixture page"); }
  }, 400_000);

  it("at No limits each message has its own wipe guard where the kept engine looks for it, and between messages nobody answers there", async () => {
    plan = [];
    const bot = await makeBot("no-limits", "Guarded");
    const guards: Array<{ file: string; token?: string }> = [];
    const guardFile = () => readFileSync(join(fixture.info.dataDir, "guards.log"), "utf8").trim().split("\n").at(-1)!; // as the launcher handed it over
    onModelCall = () => { const file = guardFile(); guards.push({ file, token: existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).token : undefined }); };
    try {
      const first = await say(bot, "first message");
      // the file stays and its socket is gone: a wipe the idle engine tried would find nobody to allow it
      expect(existsSync(guardFile())).toBe(true);
      await expect.poll(() => existsSync(JSON.parse(readFileSync(guardFile(), "utf8")).socket), { timeout: 10_000 }).toBe(false);
      const second = await say(bot, "second message");
      expect([first.started, second.started], `${first.log}\n${second.log}`).toEqual([1, 0]);
    } finally { onModelCall = undefined; }
    expect(new Set(guards.map(guard => guard.file)).size).toBe(1);
    expect(guards.every(guard => guard.token), "a guard stood at every model call").toBe(true);
    expect(new Set(guards.map(guard => guard.token)).size, "one guard per message").toBe(2);
  }, 400_000);

  // Attacks: what an engine was started for must not serve a message it was not started for. Each row first shows that the engine is kept.
  /** A chat in a folder the owner picked, with a settings file of its own, whose second message ran on the first one's engine. */
  async function keptChat(level: Level, name: string) {
    plan = [];
    const bot = await makeBot(level, name);
    const folder = join(fixture.info.dataDir, `picked-${bot.id}`);
    mkdirSync(folder); writeFileSync(join(folder, "AGENTS.md"), "fixture folder\n");
    const set = await api("PATCH", `/api/bots/${bot.id}`, { cwd: folder });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    const first = await say(bot, "first message"), second = await say(bot, "second message");
    expect([first.started, second.started, second.pid], `${first.log}\n${second.log}`).toEqual([1, 0, first.pid]);
    return { bot, folder, pid: first.pid };
  }
  /** The next message runs on an engine of its own, and the earlier one is gone. */
  async function startsFresh(chat: { bot: { id: string; threadId: string }; pid: number }) {
    const next = await say(chat.bot, "next message");
    expect(next.started, next.log).toBe(1);
    expect(next.pid).not.toBe(chat.pid);
    await expect.poll(() => pidAlive(chat.pid), { timeout: 15_000 }).toBe(false);
  }
  it.each([["no-limits", "ask"], ["full", "ask"], ["auto", "ask"]] as const)("the level lowered from %s to %s starts a fresh engine", async (from, to) => {
    const chat = await keptChat(from, `Lowered ${from}`);
    await setLevel(chat.bot.id, to);
    await startsFresh(chat);
  }, 400_000);
  it.each(["auto", "no-limits"] as const)("a folder forgotten at %s starts a fresh engine", async level => {
    const chat = await keptChat(level, `Forgotten ${level}`);
    const gone = await api("DELETE", `/api/folder-trust?folder=${encodeURIComponent(chat.folder)}&bot=${chat.bot.id}`);
    expect(gone.status, JSON.stringify(gone.body)).toBe(200);
    await startsFresh(chat);
  }, 400_000);
  it("trust withdrawn by picking another folder starts a fresh engine", async () => {
    const chat = await keptChat("auto", "Moved");
    const other = join(fixture.info.dataDir, `other-${chat.bot.id}`); mkdirSync(other);
    expect((await api("PATCH", `/api/bots/${chat.bot.id}`, { cwd: other })).status).toBe(200);
    await startsFresh(chat);
  }, 400_000);
  it.each([["added", "CLAUDE.md"], ["edited", "AGENTS.md"]])("a settings file %s in the folder between messages starts a fresh engine", async (_what, file) => {
    const chat = await keptChat("auto", `File ${file}`);
    writeFileSync(join(chat.folder, file), "another line, and a longer one\n");
    await startsFresh(chat);
  }, 400_000);
  it("Stop closes the engine; the next message starts a fresh one", async () => {
    const chat = await keptChat("auto", "Stopped");
    hold = true;
    const held = calls;
    try {
      expect((await api("POST", `/api/bots/${chat.bot.id}/messages`, { text: "stop this one", threadId: chat.bot.threadId })).status).toBe(202);
      await expect.poll(() => calls > held, { timeout: 60_000 }).toBe(true);
      expect((await api("POST", `/api/bots/${chat.bot.id}/interrupt`, { threadId: chat.bot.threadId })).status).toBe(200);
      await expect.poll(async () => (await botNow(chat.bot.id)).tasks.find((t: any) => t.threadId === chat.bot.threadId)?.busy, { timeout: 30_000 }).toBe(false);
    } finally { hold = false; }
    await startsFresh(chat);
  }, 400_000);
  it("a room's message, the owner's or a guest's, and another bot never run on the chat's engine", async () => {
    const chat = await keptChat("auto", "Host");
    const other = await makeBot("auto", "Other");
    const elsewhere = await say(other, "hello to the other bot");
    expect([elsewhere.started, elsewhere.pid === chat.pid], elsewhere.log).toEqual([1, false]);
    const made = await api("POST", "/api/groups", { name: "Kept room", memberIds: [chat.bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: chat.bot.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    const used: number[] = [];
    for (const author of ["owner", "guest"] as const) {
      const before = starts().length, answered = answers.length;
      // no desktop proof: a person Murage does not take for the owner
      const sent = await fetch(`${fixture.info.url}/api/groups/${room.id}/messages`, { method: "POST", headers: { ...(author === "owner" ? headers : {}), "content-type": "application/json" }, body: JSON.stringify({ text: `room message by ${author}` }) });
      expect(sent.status, await sent.text()).toBe(202);
      await expect.poll(async () => [answers.length > answered, (await botNow(chat.bot.id)).busy], { timeout: 90_000, interval: 250 }).toEqual([true, false]);
      expect(starts().length - before, `the ${author}'s room message has an engine of its own`).toBe(1);
      used.push(starts().at(-1)!);
    }
    expect(new Set([chat.pid, elsewhere.pid, ...used]).size, "four different engines").toBe(4);
  }, 400_000);
});
