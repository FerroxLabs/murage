// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// The owner changes the address of a saved local model server (1.0.28). What an open chat, its bot's rows and the picker say of the
// place belongs to the address the next message goes to, not to the server's id. A booted server with its real event stream, the real
// store, button, picker and "Switch them too", and two model servers: one here, one reached by a name on the network.
import { act, createElement as h, useEffect } from "react";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { LOCAL_HOSTS } from "../../server/drivers/local-inject.ts";
import { SSE_REPLAY_MAX_ENTRIES } from "../../server/sse-buffer.ts";
import { setDesktopSurfaceSecretForTest } from "../lib/live-events";
import { setComposerDraftText } from "../lib/drafts";
import { StoreProvider, useStore, type Bot } from "../state/store";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { BotFollowModelRow } from "./BotModelRows";
import { ModelChipLine } from "./ModelChip";
import { ServerCard } from "./LocalModelsSettings";
import { ModelPicker } from "./ModelPicker";
import { ChatView } from "./ChatView";

const BOX = "model-box.lan", MODEL = "house-model", FAKE_ACP = join(process.cwd(), "server/testing/fake-acp-cli.ts");
const PRIVATE_NAME = "owner-private-gateway-model";
const posix = process.platform !== "win32";
/** In the server's process: the network name leads to this machine (a test has no second one), no model app of the machine that runs the
 *  test is asked, and a Fuigo whose engine is the fake one, kept between turns as shipped. */
const instrumentation = () => `
process.env.MURAGE_PROBE_LOCAL_INJECT = '1'; globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;
const { syncBuiltinESMExports } = await import('node:module');
const dns = (await import('node:dns')).default, names = (await import('node:dns/promises')).default, fs = await import('node:fs'), path = await import('node:path');
const box = { address: '127.0.0.1', family: 4 }, one = dns.lookup, promised = names.lookup;
dns.lookup = (host, options, done) => {
  if (typeof options === 'function') [options, done] = [{}, options];
  if (host !== ${JSON.stringify(BOX)}) return one(host, options, done);
  process.nextTick(() => options?.all ? done(null, [box]) : done(null, box.address, box.family));
};
names.lookup = async (host, options) => host === ${JSON.stringify(BOX)} ? options?.all ? [box] : box : promised(host, options);
syncBuiltinESMExports();
const ports = new Set(${JSON.stringify(LOCAL_HOSTS.map((host) => new URL(host.baseUrl).port))}), real = globalThis.fetch;
globalThis.fetch = (input, init) => ports.has(new URL(String(input?.url ?? input)).port) ? Promise.reject(new TypeError('refused')) : real(input, init);
const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
if (cfg.features) delete cfg.features.warmAcpReuse;
cfg.instances.house = { driver: 'openai-compat', displayName: 'House', config: { url: 'https://gateway.example/v1' } };
cfg.instances.paid = { driver: 'openai-compat', displayName: 'Paid', config: { url: 'http://127.0.0.1:${paid.port}/v1', key: 'fixture-upstream' } };
cfg.instances.fuigohouse = { driver: 'fuigoAgent', displayName: 'Fuigo house', config: { cli: ${JSON.stringify(FAKE_ACP)} }, environment: {
  FAKE_ACP_SPAWN_LOG: path.join(process.env.MURAGE_DATA_DIR, 'fuigo.spawns'), FAKE_ACP_RPC_FULL_LOG: path.join(process.env.MURAGE_DATA_DIR, 'fuigo.rpc'),
  FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_READY_METHOD: '_fuigo/mcp_initialized', FAKE_ACP_MCP_CONNECT: '1', FAKE_ACP_PROMPT_SCOPE: '1' } };
cfg.instances.droidhouse = { driver: 'droidAgent', displayName: 'Droid house', config: { cli: ${JSON.stringify(FAKE_ACP)} }, environment: {
  FACTORY_HOME_OVERRIDE: path.join(process.env.MURAGE_DATA_DIR, 'droid-home'), FACTORY_API_KEY: 'fixture', FAKE_ACP_RPC_FULL_LOG: path.join(process.env.MURAGE_DATA_DIR, 'droid.rpc') } };
cfg.instances.modelcheck = { ...cfg.instances.droidhouse, environment: { ...cfg.instances.droidhouse.environment,
  FACTORY_HOME_OVERRIDE: path.join(process.env.MURAGE_DATA_DIR, 'model-check'),
  FAKE_ACP_MODE: 'set-model-invalid-params', FAKE_ACP_RPC_FULL_LOG: path.join(process.env.MURAGE_DATA_DIR, 'model-check.rpc') } };
fs.writeFileSync(file, JSON.stringify(cfg));
`;

/** A llama.cpp as it answers. While `held`, it takes requests and says nothing. */
class ModelServer {
  prompts: string[] = [];
  model = MODEL;
  otherModel: string | undefined;
  reverseCatalog = false;
  ollama: "here" | "cloud" | undefined;
  tagsOnline = true;
  listTags = true;
  listModels = true;
  discoveryOnline = true;
  /** Chat requests it has taken, answered or not. */
  asked = 0;
  /** Its next answer asks for one of the tools it was offered. */
  wantsTool = false;
  /** Requests it has taken and not answered yet. */
  waiting = 0;
  private gate: Promise<void> | undefined;
  private open = () => {};
  private server!: Server;
  hold() { this.gate = new Promise((resolve) => { this.open = resolve; }); }
  release() { this.open(); this.gate = undefined; }
  get port() { return (this.server.address() as AddressInfo).port; }
  async start() {
    this.server = createServer(async (req, res) => {
      let body = ""; for await (const chunk of req) body += chunk;
      if (req.url === "/v1/chat/completions") this.asked++;
      this.waiting++; await this.gate; this.waiting--;
      if (!this.discoveryOnline && req.url !== "/v1/chat/completions") { res.destroy(); return; }
      const json = (value: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
      if (req.url === "/props") return json({ total_slots: 1, default_generation_settings: { n_ctx: 32768 } });
      if (req.url === "/v1/models") {
        const ids = this.listModels ? [this.model, ...(this.otherModel ? [this.otherModel] : [])] : [];
        return json({ object: "list", data: (this.reverseCatalog ? ids.reverse() : ids).map(id => ({ id, object: "model", owned_by: "llamacpp" })) });
      }
      if (req.url === "/api/tags" && !this.tagsOnline) { res.writeHead(503); return res.end("{}"); }
      if (this.ollama && req.url === "/api/tags") return json({ models: !this.listTags ? [] : [{
        name: this.model, ...(this.ollama === "cloud" ? { remote_host: "https://ollama.com", remote_model: "remote:cloud" } : {}),
      }] });
      if (this.ollama && req.url === "/api/ps") return json({ models: this.ollama === "here" ? [{ name: this.model }] : [] });
      if (req.url !== "/v1/chat/completions") { res.writeHead(404); return res.end("{}"); }
      this.prompts.push(body);
      const choice = (delta: object, finish_reason: string | null = null) => ({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] });
      res.writeHead(200, { "content-type": "text/event-stream" });
      const tool = this.wantsTool ? JSON.parse(body).tools?.[0]?.function.name as string | undefined : undefined;
      this.wantsTool = false;
      res.end([tool ? choice({ role: "assistant", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: tool, arguments: "{}" } }] }) : choice({ role: "assistant", content: "Fixture answer." }), choice({}, tool ? "tool_calls" : "stop")].map((row) => `data: ${JSON.stringify(row)}\n\n`).join("") + "data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
  }
  async stop() { this.release(); this.server.closeAllConnections(); await new Promise((resolve) => this.server.close(resolve)); }
}
const here = new ModelServer(), away = new ModelServer(), paid = new ModelServer();
const hereAt = () => `127.0.0.1:${here.port}`, awayAt = () => `${BOX}:${away.port}`;

let server: VerificationServer, headers: Record<string, string>, restore: () => void;
const transport = globalThis.fetch;
const api = async (method: string, path: string, body?: unknown, over: Record<string, string> = headers) => {
  const response = await transport(server.info.url + path, { method, headers: { ...over, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
/** The engine lists this window asks for: how many it has read, and a way to keep the answers from it for a while (those asked for from then on). */
const lists = { read: 0, waiting: 0, gate: undefined as Promise<void> | undefined, open: () => {},
  hold() { this.gate = new Promise((resolve) => { this.open = resolve; }); }, release() { this.open(); this.gate = undefined; } };
/** The order of the latest engine list this window was given (server/index.ts listOrder). */
let listTaken = 0;
const localReading = { ...lists, started: 0 };
/** Engine list or server status requests that this window gets no usable answer to. */
let refused: { read: number } | undefined;
const pageFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const path = String(input);
  const read = path.startsWith("/api/instances") ? lists : /^\/api\/local-models\/servers\/[^/]+$/.test(path) ? localReading : undefined;
  if (read === localReading) localReading.started++;
  if (read && read === refused) { read.read++; return new Response("{}", { status: 503 }); }
  const gate = read?.gate;
  const answer = await transport(path.startsWith("/") ? server.info.url + path : input, init);
  if (read) {
    if (gate) { read.waiting++; await gate; read.waiting--; }
    read.read++;
    if (read === lists) listTaken = (await answer.clone().json()).listed?.n ?? listTaken;
  }
  return answer;
};
/** The browser's event stream over the real one. */
class Events {
  static open: Events[] = [];
  /** When this window was told that its engine list is out of date. */
  static told: number[] = [];
  static held: Array<() => void> | undefined;
  onopen: (() => void) | null = null; onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  controller = new AbortController();
  resumed: boolean | undefined;
  constructor(readonly url: string) { Events.open.push(this); void this.read(new URL(url, server.info.url)); }
  async read(url: URL) {
    try {
      const response = await transport(url, { signal: this.controller.signal, headers });
      this.onopen?.();
      let buffer = ""; const decoder = new TextDecoder();
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
          const lines = buffer.slice(0, end).split("\n"); buffer = buffer.slice(end + 2);
          for (const line of lines) if (line.startsWith("data: ")) {
            const data = line.slice(6);
            const deliver = () => this.onmessage?.({ data, lastEventId: lines.find((row) => row.startsWith("id: "))?.slice(4) ?? "" });
            const frame = JSON.parse(data);
            if (frame.kind === "hello") this.resumed = frame.resumed;
            if (frame.kind === "instances.changed") {
              Events.told.push(Date.now());
              if (Events.held) { Events.held.push(deliver); continue; }
            }
            deliver();
          }
        }
      }
    } catch (error) { if (!this.controller.signal.aborted) throw error; }
  }
  close() { this.controller.abort(); }
}

async function desktopSecret() {
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret };
  setDesktopSurfaceSecretForTest(headers["x-murage-surface-secret"]!);
}
beforeAll(async () => {
  await here.start(); await away.start(); await paid.start();
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation() });
  await desktopSecret();
  restore = installDOMHarness();
}, 120_000);
afterAll(async () => { restore?.(); await server?.close(); await here.stop(); await away.stop(); await paid.stop(); });
afterEach(async () => {
  cleanup(); Events.open.splice(0).forEach((stream) => stream.close()); vi.unstubAllGlobals(); localStorage.clear();
  Events.held = undefined; refused = undefined;
  here.release(); away.release(); lists.release(); localReading.release();
  for (const path of made.splice(0)) await api("DELETE", path);
  for (const model of [here, away, paid]) Object.assign(model, {
    model: MODEL, otherModel: undefined, reverseCatalog: false, ollama: undefined, tagsOnline: true, listTags: true, prompts: [], asked: 0, wantsTool: false, listModels: true, discoveryOnline: true,
  });
});

const until = async (what: string, check: () => boolean | Promise<boolean>, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await check());) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await act(async () => { await new Promise((resolve) => setTimeout(resolve, 25)); }); }
};
/** What a test made on the server, the newest first. */
const made: string[] = [];
const save = (id: string, at: string) => api("PATCH", `/api/local-models/servers/${id}`, { address: `http://${at}` });
/** A saved server at `at` that has answered, and a bot on its model with a second chat on a model of its own. */
async function world(at: string, instanceId = "house", saved: object = { name: "Workshop", kind: "llamacpp" }, modelName = MODEL) {
  const added = await api("POST", "/api/local-models/servers", { address: `http://${at}`, ...saved });
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  made.unshift(`/api/local-models/servers/${added.body.server.id}`);
  const model = `${added.body.server.id}::${modelName}`, modelSelection = { instanceId, model };
  const created = await api("POST", "/api/bots", { name: "Sable", modelSelection });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as Bot;
  made.unshift(`/api/bots/${bot.id}`);
  expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection })).status).toBe(200);
  // a read can share the answer of one that began before the server was added (server/harness/registry.ts describe)
  await until("the new server's model is in the list", async () => JSON.stringify((await api("GET", "/api/instances?fresh=1")).body).includes(model));
  return { id: added.body.server.id as string, bot };
}
/** One window on that bot's chat: its model button and picker, and its "Switch them too". */
function connectWindow() {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("EventSource", Events);
  vi.stubGlobal("fetch", pageFetch);
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
}
async function look(bot: Bot) {
  connectWindow();
  function Chat() {
    const { state } = useStore(), now = state.bots.find((row) => row.id === bot.id);
    return now && state.instances.length ? h("div", null, h(ModelPicker, { bot: now, threadId: bot.threadId }), h(BotFollowModelRow, { bot: now }), h(ModelChipLine, { bot: now })) : null;
  }
  mount(h(StoreProvider, null, h(Chat)));
  await until("the chat is drawn", () => Boolean(chip()) && Boolean(row()));
}
const chip = () => document.querySelector("[data-chip-payer]")?.textContent;
const row = () => document.querySelector("[data-follow-model-row] button")?.textContent;
const both = (payer: string) => chip() === ` · ${payer}` && row() === `Switch them too · ${payer}`;
const said = () => `${document.body.textContent} ${[...document.querySelectorAll("[title],[aria-label]")].map((node) => `${node.getAttribute("title")} ${node.getAttribute("aria-label")}`).join(" ")}`;
const HERE = /runs here|nothing to pay|· this computer/i;
const openPicker = async () => { await act(async () => { document.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click(); }); await until("the picker is drawn", () => Boolean(document.querySelector("[data-account]"))); };
const account = (id: string) => document.querySelector(`[data-account="${id}"]`);
async function send(bot: Bot, text: string) { expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBeLessThan(300); }
const idle = async (bot: Bot) => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: Bot) => entry.id === bot.id).tasks.every((task: { busy?: boolean }) => !task.busy);

it("a second window moves the server while the first is typing a key", async () => {
  const { id } = await world(hereAt());
  const saved = (await api("GET", "/api/local-models")).body.servers.find((s: { id: string }) => s.id === id);
  vi.stubGlobal("fetch", pageFetch);
  mount(h(ServerCard, { server: saved, now: Date.now(), onChanged: vi.fn(), onTested: vi.fn() }));
  const click = async (label: string) => act(async () => { [...document.querySelectorAll("button")].find(b => b.textContent === label)!.click(); });
  await click("Edit Workshop");
  const field = (name: string) => document.querySelector<HTMLInputElement>(`[aria-label^="${name} for "]`);
  await act(async () => {
    const key = field("API key")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(key, "replacement");
    key.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect((await save(id, awayAt())).status).toBe(200);
  await click("Save changes");
  await until("save ended", () => !document.body.textContent?.includes("Saving…"));
  expect([field("Address")?.value, field("API key")?.value]).toEqual([`http://${awayAt()}/v1`, ""]);
  expect((await api("GET", "/api/local-models")).body.servers.find((s: { id: string }) => s.id === id).hasKey).toBe(false);
}, 60_000);

it("this computer to the network, with the chat open: it says so at once, before the new address has answered, and the next message goes there", async () => {
  const { id, bot } = await world(hereAt());
  await look(bot);
  await until("it runs here", () => both("this computer"));
  away.hold();
  Events.told = [];
  const saved = save(id, awayAt()).then((answer) => ({ ...answer, at: Date.now() }));
  await until(`it goes by the new address (now ${chip()})`, () => both(`through ${awayAt()}`));
  const { status, at } = await saved;
  expect(status).toBe(200);
  // told when it was saved, not after the 1.2 seconds the new address is given to answer
  expect(at - Events.told[0]!).toBeGreaterThan(600);
  expect(said()).not.toMatch(HERE);
  away.release();
  await openPicker();
  await until("the new address has answered", () => both("through llama.cpp on Workshop"));
  expect(account("local")).toBeNull();
  expect(said()).not.toMatch(HERE);
  await send(bot, "after the move");
  await until("the message arrived", () => away.prompts.some((prompt) => prompt.includes("after the move")));
  expect(here.prompts).toEqual([]);
  await until("idle", () => idle(bot));
}, 90_000);

it("the network to this computer: it runs here only once this computer has answered, and the next message goes here", async () => {
  const { id, bot } = await world(awayAt());
  await look(bot);
  await until("it is reached through its name", () => both("through llama.cpp on Workshop"));
  here.hold();
  expect((await save(id, hereAt())).status).toBe(200);
  await until(`it goes by the new address (now ${chip()})`, () => both(`through ${hereAt()}`));
  expect(said()).not.toMatch(HERE);
  here.release();
  await openPicker();
  await until("this computer has answered", () => both("this computer"));
  await send(bot, "after coming home");
  await until("the message arrived", () => here.prompts.some((prompt) => prompt.includes("after coming home")));
  expect(away.prompts).toEqual([]);
  await until("idle", () => idle(bot));
}, 90_000);

it("edited while the picker is open and still reading the old address: its late answer does not bring this computer back", async () => {
  const { id, bot } = await world(hereAt());
  await look(bot);
  await until("it runs here", () => both("this computer"));
  here.hold();
  const before = lists.read;
  await openPicker();
  await until("the picker is asking the old address", () => here.waiting > 0);
  // the list this window asks for when it is told takes its time, and so does the new address
  lists.hold(); away.hold(); Events.told = [];
  const saved = save(id, awayAt());
  await until("it was told", () => Events.told.length > 0);
  expect(said()).not.toMatch(HERE);
  // now the old address answers the picker, as well as it ever did
  here.release();
  await until(`the picker's own list goes by the new address (now ${chip()})`, () => lists.read > before && both(`through ${awayAt()}`));
  expect(account("local")).toBeNull();
  expect(account(`through:${awayAt()}`)).toBeTruthy();
  expect((await saved).status).toBe(200);
  lists.release();
  await until("every list is in", () => lists.waiting === 0);
  expect(both(`through ${awayAt()}`)).toBe(true);
  expect(said()).not.toMatch(HERE);
}, 90_000);

it("there and back again, and a server that was taken off the list: neither keeps an old finding", async () => {
  const { id, bot } = await world(hereAt());
  const place = async () => { const option = (await api("GET", "/api/instances")).body.instances.find((entry: any) => entry.instanceId === "house").models.options.find((entry: any) => entry.id === `${id}::${MODEL}`); return [option.localServer, option.localPlace]; };
  expect(await place()).toEqual(["llama.cpp on Workshop", "here"]);
  here.hold(); away.hold();
  await save(id, awayAt());
  // back at the address that answered before, and read while it has not answered again
  const back = save(id, hereAt());
  await until("it is saved", () => readFileSync(join(server.info.dataDir, "local-models", "local-servers.json"), "utf8").includes(hereAt()));
  expect(await place()).toEqual([hereAt(), undefined]);
  expect((await back).status).toBe(200);
  here.release(); away.release();
  await api("GET", "/api/instances?fresh=1");
  expect(await place()).toEqual(["llama.cpp on Workshop", "here"]);
  await look(bot);
  await until("it runs here", () => both("this computer"));
  await api("DELETE", `/api/local-models/servers/${id}`);
  await until("it no longer runs here", () => !HERE.test(said()));
}, 90_000);

it.skipIf(!posix)("a Fuigo kept from the last turn does not take the next one to the old address", async () => {
  const { id, bot } = await world(hereAt(), "fuigohouse");
  const lines = (name: string) => { const file = join(server.info.dataDir, name); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []; };
  const asked = () => lines("fuigo.rpc").filter((line) => JSON.parse(line).method === "session/prompt").length;
  const turn = async (text: string) => { const before = asked(); await send(bot, text); await until(text, () => asked() === before + 1, 40_000); await until("idle", () => idle(bot), 40_000); return lines("fuigo.spawns").length; };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const first = await turn("first");
  expect(await turn("second"), "the engine is kept between turns").toBe(first);
  expect((await save(id, awayAt())).status).toBe(200);
  expect(await turn("third"), "a new engine, which reads the new address").toBe(first + 1);
  expect(readFileSync(join(server.info.dataDir, ".fuigo", "config.toml"), "utf8")).toContain(`base_url = "http://${awayAt()}/v1"`);
}, 180_000);

it.skipIf(!posix)("an engine with a home of its own is sent to the new address too", async () => {
  const { id, bot } = await world(hereAt(), "droidhouse");
  const settings = join(server.info.dataDir, "droid-home", ".factory", "settings.json");
  const routes = () => existsSync(settings) ? JSON.parse(readFileSync(settings, "utf8")).customModels.map((entry: { model: string; baseUrl: string }) => [entry.model, entry.baseUrl]) : [];
  await send(bot, "first");
  await until("the first turn is set up", () => routes().length === 1, 40_000); await until("idle", () => idle(bot), 40_000);
  expect(routes()).toEqual([[MODEL, `http://${hereAt()}/v1`]]);
  expect((await save(id, awayAt())).status).toBe(200);
  await send(bot, "second");
  await until("the second turn is set up", () => routes().length === 1, 40_000); await until("idle", () => idle(bot), 40_000);
  expect(routes()).toEqual([[MODEL, `http://${awayAt()}/v1`]]);
}, 120_000);

it("links a refused model selection to the original message", async () => {
  const { bot } = await world(hereAt(), "modelcheck");
  const file = join(server.info.dataDir, "model-check.rpc");
  const sendId = crypto.randomUUID();
  const result = await api("POST", `/api/bots/${bot.id}/messages`, { text: "my message", threadId: bot.threadId, sendId });
  expect(result.status).toBeLessThan(300);
  await until("model selection", () => existsSync(file) && readFileSync(file, "utf8").includes("session/set_model"));
  await until("idle", () => idle(bot));
  expect(readFileSync(file, "utf8")).not.toContain("session/prompt");
  const messages: Bot["messages"] = (await api("GET", `/api/threads/${bot.threadId}/messages`)).body.messages;
  const source = messages.find(row => row.sendId === sendId);
  expect(source?.text).toBe("my message");
  expect(messages.find(row => row.tool?.errorKind === "model_unavailable")?.tool).toMatchObject({
    sourceMessageId: source!.id, name: expect.stringContaining(MODEL),
  });
});

it("a reader who is not the owner is not given the address the owner moved a server to", async () => {
  const { id } = await world(hereAt());
  away.hold();
  expect((await save(id, awayAt())).status).toBe(200);
  const answer = await api("GET", "/api/instances", undefined, {});
  expect(answer.status).toBe(200);
  expect(JSON.stringify(answer.body)).toContain(`${id}::${MODEL}`);
  expect(JSON.stringify(answer.body)).not.toContain(BOX);
}, 60_000);

it("the names in the owner's own Fuigo settings stay with the owner", async () => {
  await world(hereAt(), "fuigohouse");
  mkdirSync(join(server.info.dataDir, ".fuigo"), { recursive: true });
  writeFileSync(join(server.info.dataDir, ".fuigo", "config.toml"), `[model."${PRIVATE_NAME}"]\nmodel = "x"\nbase_url = "https://gateway.example/v1"\n`);
  const fuigo = async (over?: Record<string, string>) => { const answer = await api("GET", "/api/instances?fresh=1", undefined, over); expect(answer.status).toBe(200); return answer.body.instances.find((entry: any) => entry.instanceId === "fuigohouse").models; };
  // a read of its list that began before the file was written may still be on its way
  await until("the owner's own window has the name", async () => (await fuigo()).otherService?.includes(PRIVATE_NAME) === true);
  expect(JSON.stringify(await fuigo({}))).not.toContain(PRIVATE_NAME);
}, 60_000);

/** The phone header's line, drawn from the same store. */
const phoneLine = () => document.querySelector("[data-chip-line]")?.textContent;
it("a server nobody named goes by its present address, not by the one it was added with", async () => {
  const { id, bot } = await world(hereAt(), "house", { kind: "openai" });
  await look(bot);
  await until(`it goes by its address (now ${chip()})`, () => both(`through ${hereAt()}`));
  // as the settings form sends it: with the name the form was given
  lists.hold(); Events.told = [];
  expect((await api("PATCH", `/api/local-models/servers/${id}`, { address: `http://${awayAt()}`, name: hereAt() })).status).toBe(200);
  await until("it was told", () => Events.told.length > 0);
  // no list has come yet: the old address is gone all the same
  expect(said()).not.toContain(hereAt());
  lists.release();
  await until(`it goes by the new address (now ${chip()})`, () => both(`through ${awayAt()}`));
  await openPicker();
  await until("the picker's own list is in", () => Boolean(account(`through:${awayAt()}`)));
  expect(said()).not.toContain(hereAt());
  expect(said()).not.toContain("Server on this computer");
  expect((await api("GET", "/api/local-models")).body.servers.find((row: { id: string }) => row.id === id).name).toBe(awayAt());
}, 90_000);

it("an answer to the picker that left before the address changed and comes in last is dropped, on the phone too", async () => {
  const { id, bot } = await world(hereAt());
  await look(bot);
  await until("it runs here", () => both("this computer"));
  lists.hold();
  await openPicker();
  await until("the old answer has left the server", () => lists.waiting > 0);
  const old = lists.waiting, letOldIn = lists.open;
  lists.gate = undefined; Events.told = [];
  const before = lists.read;
  expect((await save(id, awayAt())).status).toBe(200);
  await until("both notices and the list asked for after them are in", () => Events.told.length >= 2 && lists.read > before && both("through llama.cpp on Workshop"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_000)); });
  expect(phoneLine()).toContain("through llama.cpp on Workshop");
  const read = lists.read;
  letOldIn();
  await until("the old answer is in", () => lists.waiting === 0 && lists.read >= read + old);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 200)); });
  expect(both("through llama.cpp on Workshop"), `now ${chip()}`).toBe(true);
  expect(phoneLine()).not.toContain("this computer");
  expect(said()).not.toMatch(HERE);
}, 90_000);

const GONE = "This bot's AI connection is unavailable. Choose another model, or reconnect your provider in App Settings.";
const words = async (bot: Bot) => JSON.stringify((await api("GET", `/api/threads/${bot.threadId}/messages`)).body);
it.each(["restart", "reconnect", "resumed reconnect"] as const)("the cloud destination of a saved Ollama alias is disclosed before sending after %s", async mode => {
  const alias = "helper:latest";
  here.model = alias;
  here.ollama = mode === "restart" ? "cloud" : "here";
  const { bot } = await world(hereAt(), "house", { name: "Workshop", kind: "ollama" }, alias);
  const { instances } = (await api("GET", "/api/instances")).body;
  const verification = instances.find((item: { instanceId: string }) => item.instanceId === "verification");
  expect((await api("PATCH", `/api/bots/${bot.id}`, {
    modelSelection: { instanceId: "verification", model: verification.models.default },
  })).status).toBe(200);
  if (mode === "restart") {
    await server.restart();
    await desktopSecret();
    here.hold();
  }
  connectWindow();
  function Chat() {
    const { state, dispatch } = useStore();
    const current = state.bots.find(row => row.id === bot.id);
    useEffect(() => { if (current) dispatch({ type: "select", id: bot.id }); }, [Boolean(current), dispatch]);
    return current && h(ChatView, { bot: current });
  }
  mount(h(StoreProvider, null, h(Chat)));
  const modelButton = () => document.querySelector<HTMLButtonElement>('[aria-label^="Thread model:"]');
  const line = () => modelButton()?.textContent ?? "";
  const title = () => modelButton()?.getAttribute("aria-label") ?? "";
  const sendButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
  if (mode !== "restart") {
    await expect.poll(line, { timeout: 20_000 }).toContain("this computer");
    const current = Events.open.at(-1)!;
    const resumed = mode === "resumed reconnect";
    if (resumed) {
      expect((await api("PATCH", `/api/bots/${bot.id}`, { name: "Sable connected" })).status).toBe(200);
      await until("the previous stream applied a numbered edit", () => document.querySelector("[data-chat-header-name]")?.textContent === "Sable connected");
      here.ollama = "cloud";
      here.hold();
    }
    await act(async () => { window.dispatchEvent(new Event("offline")); });
    expect(current.controller.signal.aborted).toBe(true);
    if (!resumed) {
      await server.restart();
      await desktopSecret();
      here.ollama = "cloud";
      here.hold();
    }
    await act(async () => { window.dispatchEvent(new Event("online")); });
    await until("the new stream is checking the destination", () => Events.open.at(-1) !== current && Events.open.at(-1)?.resumed === resumed && !title().includes("this computer"));
    if (resumed) expect(new URL(Events.open.at(-1)!.url, server.info.url).searchParams.get("since") ?? "").toMatch(/:\d+$/);
  }
  await until("the saved alias is drawn and its server is being asked", () => title().includes(alias) && here.waiting > 0);
  await act(async () => { setComposerDraftText(`bot:${bot.id}:${bot.threadId}`, "Send only after the destination is shown"); });
  expect.soft(line()).toContain("Checking…");
  expect.soft(title()).not.toContain("this computer");
  expect.soft(sendButton()).toBeNull();
  expect(here.asked).toBe(0);
  here.release();
  await expect.poll(line, { timeout: 7_000 }).toContain("runs on ollama.com");
  expect(title()).toContain("runs on ollama.com");
  expect(here.asked).toBe(0);
  await act(async () => { modelButton()!.click(); });
  await until("the cloud group in the picker is drawn", () => Boolean(account("ollama-cloud")));
  expect(account("ollama-cloud")?.textContent).toContain(alias);
  expect(account("ollama-cloud")?.textContent).toContain("These models run on ollama.com");
  await act(async () => { modelButton()!.click(); });
  await until("the prepared message can now be sent", () => Boolean(sendButton() && !sendButton()?.disabled));
  await act(async () => { sendButton()!.click(); });
  await until("the selected alias received the message", () => here.prompts.some(prompt => prompt.includes("Send only after the destination is shown")));
  expect(here.prompts.map(prompt => JSON.parse(prompt).model)).toEqual([alias]);
  await until("the turn settled", () => idle(bot));
}, 60_000);

it("a scoped probe tells a warm picker that the same Ollama alias moved to the cloud", async () => {
  const alias = "helper:latest";
  here.model = alias;
  here.ollama = "here";
  const { id, bot } = await world(hereAt(), "house", { name: "Workshop", kind: "ollama" }, alias);
  await look(bot);
  await openPicker();
  await until("the loaded model is in the local group", () => both("this computer") && Boolean(account("local")?.textContent?.includes(alias)));
  const checkButton = () => document.querySelector('[title="Check for new models"]');
  await until("the picker's opening scan settled", () => Boolean(checkButton() && !checkButton()?.hasAttribute("aria-disabled")));
  here.ollama = "cloud";
  expect((await api("GET", `/api/local-models/servers/${id}`)).status).toBe(200);
  await expect.poll(chip, { timeout: 7_000 }).toBe(" · runs on ollama.com");
  expect(account("ollama-cloud")?.textContent).toContain(alias);
  expect(account("local")).toBeNull();
}, 60_000);

it.each(["listed", "unlisted", "unreachable", "moved", "moved after a fresh list"])("a saved local chat names its model across restart (%s discovery)", async discovery => {
  const moved = discovery.startsWith("moved");
  const { id, bot } = await world(hereAt(), "house", moved ? { kind: "openai" } : undefined);
  const { instances } = (await api("GET", "/api/instances")).body;
  const verification = instances.find((item: { instanceId: string }) => item.instanceId === "verification");
  expect((await api("PATCH", `/api/bots/${bot.id}`, {
    modelSelection: { instanceId: "verification", model: verification.models.default },
  })).status).toBe(200);
  here.listModels = discovery === "listed";
  here.discoveryOnline = discovery !== "unreachable";
  await server.restart();
  await desktopSecret();
  expect((await api("GET", `/api/local-models/servers/${id}`, undefined, {})).status).toBe(404);
  lists.hold();
  here.hold();
  connectWindow();
  let visible: Bot["messages"] = [];
  let refresh!: ReturnType<typeof useStore>["refreshInstances"];
  function Chat() {
    const { state, dispatch, refreshInstances } = useStore();
    refresh = refreshInstances;
    const current = state.bots.find(row => row.id === bot.id);
    useEffect(() => { if (current) dispatch({ type: "select", id: bot.id }); }, [Boolean(current), dispatch]);
    if (!current) return null;
    visible = current.messages;
    return h(ChatView, { bot: current });
  }
  mount(h(StoreProvider, null, h(Chat)));
  const title = () => document.querySelector('[aria-label^="Thread model:"]')?.getAttribute("aria-label") ?? "";
  await until("the saved thread and name are drawn while its server is checked", () => title().includes(MODEL) && here.waiting > 0);
  expect.soft(title()).toBe(`Thread model: ${MODEL} · Checking…`);
  lists.release();
  here.release();
  if (discovery === "unreachable") {
    await until("the server is marked unavailable after a failed read", () => title().includes("local server unavailable"));
  }
  await act(async () => { await send(bot, "after restarting"); });
  await until("the model has answered", async () => (await words(bot)).includes("Fixture answer."));
  await until("the reply reached the selected chat", () => visible.some(message => message.text === "Fixture answer." && message.turnTerminal));
  expect(visible.find(message => message.text === "Fixture answer.")).toMatchObject({
    engine: { instanceId: bot.modelSelection.instanceId, model: bot.modelSelection.model },
  });
  expect(here.prompts).toHaveLength(1);
  if (moved) {
    await expect.poll(title, { timeout: 20_000 }).toBe(`Thread model: ${MODEL} · ${hereAt()}`);
    away.listModels = false;
    const delayedNotice = discovery === "moved after a fresh list";
    if (delayedNotice) Events.held = [];
    else { away.hold(); lists.hold(); }
    Events.told = [];
    const saved = save(id, awayAt());
    await until("the other window's address edit reached this window", () => Events.told.length > 0);
    if (delayedNotice) {
      expect((await saved).status).toBe(200);
      await act(async () => { await refresh(); });
      const notices = Events.held!;
      Events.held = undefined;
      await act(async () => { for (const notice of notices) notice(); });
      expect(title()).not.toContain(hereAt());
    } else expect(title()).toBe(`Thread model: ${MODEL} · Checking…`);
    away.release();
    expect((await saved).status).toBe(200);
    lists.release();
    await expect.poll(title, { timeout: 20_000 }).toBe(`Thread model: ${MODEL} · ${awayAt()}`);
    await send(bot, "after the move");
    await until("the next message reached the new address", () => away.prompts.some(prompt => prompt.includes("after the move")));
    await until("idle", () => idle(bot));
    expect(here.prompts).toHaveLength(1);
    return;
  }
  if (discovery === "unreachable") expect(title()).toBe(`Thread model: ${MODEL} · llama.cpp on Workshop`);
  else await expect.poll(title, { timeout: 20_000 }).toContain(`Thread model: ${MODEL} · llama.cpp on Workshop`);
}, 60_000);

function lookAtChat(bot: Bot) {
  connectWindow();
  function Chat() {
    const { state, dispatch } = useStore();
    const current = state.bots.find(row => row.id === bot.id);
    useEffect(() => { if (current) dispatch({ type: "select", id: bot.id }); }, [Boolean(current), dispatch]);
    return current && h(ChatView, { bot: current });
  }
  mount(h(StoreProvider, null, h(Chat)));
  const modelButton = () => document.querySelector<HTMLButtonElement>('[aria-label^="Thread model:"]');
  const title = () => modelButton()?.getAttribute("aria-label") ?? "";
  const line = () => modelButton()?.textContent ?? "";
  const sendButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]');
  return { modelButton, title, line, sendButton };
}

/** This window takes in an engine list that the server answered after now. */
async function freshList() {
  const now = (await api("GET", "/api/instances")).body.listed.n;
  await until("a later engine list arrived", () => {
    if (listTaken <= now) window.dispatchEvent(new Event("focus"));
    return listTaken > now;
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)); });
}

async function lookAtUnlistedModel(discoveryOnline = true) {
  const { id, bot } = await world(hereAt(), "house", { kind: "openai" });
  here.listModels = false;
  await expect.poll(async () => JSON.stringify((await api("GET", "/api/instances?fresh=1")).body)).not.toContain(bot.modelSelection.model);
  here.discoveryOnline = discoveryOnline;
  if (!discoveryOnline) lists.hold();
  return { id, bot, ...lookAtChat(bot) };
}

it.each([
  { what: "tags fail", failed: { tagsOnline: false } },
  { what: "tags fail and the model list leaves it out", failed: { tagsOnline: false, listModels: false } },
  { what: "tags and the model list are empty", failed: { listTags: false, listModels: false } },
  { what: "tags fail and the model list leaves out one chat's own pick", failed: { tagsOnline: false, listModels: false }, chatOnly: true },
])("keeps a warm Ollama cloud warning and Send when $what but chat works", async ({ failed, chatOnly }) => {
  const alias = "helper:latest";
  here.model = alias;
  here.ollama = "cloud";
  const { id, bot } = await world(hereAt(), "house", { name: "Workshop", kind: "ollama" }, alias);
  if (chatOnly) {
    const { instances } = (await api("GET", "/api/instances")).body;
    const verification = instances.find((item: { instanceId: string }) => item.instanceId === "verification");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "verification", model: verification.models.default } })).status).toBe(200);
  }
  const { title, line, sendButton } = lookAtChat(bot);
  await freshList();
  await expect.poll(title).toContain("runs on ollama.com");
  await act(async () => { setComposerDraftText(`bot:${bot.id}:${bot.threadId}`, "Keep the destination visible"); });
  await until("the warm composer can send", () => Boolean(sendButton() && !sendButton()?.disabled));

  Object.assign(here, failed);
  await act(async () => { expect((await api("GET", `/api/local-models/servers/${id}`)).body.status).toBe("running"); });
  await freshList();
  expect((await api("PATCH", `/api/bots/${bot.id}`, { name: "Sable after discovery" })).status).toBe(200);
  await until("the chat received events through the failed tags read", () => document.querySelector("[data-chat-header-name]")?.textContent === "Sable after discovery");
  await until("the composer can still send", () => Boolean(sendButton() && !sendButton()?.disabled));
  expect.soft(title()).toContain("runs on ollama.com");
  expect.soft(line()).toContain("runs on ollama.com");
  await act(async () => { sendButton()!.click(); });
  await until("the same alias received the message", () => here.prompts.some(prompt => prompt.includes("Keep the destination visible")));
  expect(here.prompts.map(prompt => JSON.parse(prompt).model)).toEqual([alias]);
  await until("the turn settled", () => idle(bot));

  Object.assign(here, { tagsOnline: true, listTags: true, listModels: true });
  here.ollama = "here";
  expect((await api("GET", `/api/local-models/servers/${id}`)).status).toBe(200);
  await expect.poll(line, { timeout: 7_000 }).toContain("this computer");

  here.ollama = "cloud";
  expect((await api("GET", `/api/local-models/servers/${id}`)).status).toBe(200);
  await expect.poll(line, { timeout: 7_000 }).toContain("runs on ollama.com");
  away.model = alias;
  away.tagsOnline = false;
  expect((await save(id, awayAt())).status).toBe(200);
  await expect.poll(line, { timeout: 7_000 }).toContain("through Ollama on Workshop");
  expect(title()).not.toContain("runs on ollama.com");
}, 60_000);

it("a local alias replaced by a cloud one while Ollama's list fails no longer says this computer before Send", async () => {
  const alias = "helper:latest";
  here.model = alias;
  here.ollama = "here";
  const { id, bot } = await world(hereAt(), "house", { name: "Workshop", kind: "ollama" }, alias);
  const { title, line, sendButton } = lookAtChat(bot);
  await expect.poll(line, { timeout: 7_000 }).toContain("this computer");
  await act(async () => { setComposerDraftText(`bot:${bot.id}:${bot.threadId}`, "Where does this go"); });
  await until("the warm composer can send", () => Boolean(sendButton() && !sendButton()?.disabled));

  here.ollama = "cloud";
  here.tagsOnline = false;
  await act(async () => { expect((await api("GET", `/api/local-models/servers/${id}`)).body.status).toBe("running"); });
  await freshList();
  await until("the composer can send again", () => Boolean(sendButton() && !sendButton()?.disabled));
  expect(title()).toContain(alias);
  expect.soft(line()).not.toContain("this computer");
  expect.soft(title()).not.toContain("this computer");
  expect.soft(said()).not.toMatch(HERE);
  await act(async () => { sendButton()!.click(); });
  await until("the alias received the message", () => here.prompts.some(prompt => prompt.includes("Where does this go")));
  await until("the turn settled", () => idle(bot));
}, 60_000);

it.each(["status", "engine list"] as const)("a refused %s request leaves the message box usable and claims no place", async request => {
  const alias = "helper:latest";
  here.model = alias;
  here.ollama = "here";
  const { id, bot } = await world(hereAt(), "house", { name: "Workshop", kind: "ollama" }, alias);
  const { title, line, sendButton } = lookAtChat(bot);
  await expect.poll(line, { timeout: 7_000 }).toContain("this computer");
  await act(async () => { setComposerDraftText(`bot:${bot.id}:${bot.threadId}`, "Still goes out"); });
  await until("the composer can send", () => Boolean(sendButton() && !sendButton()?.disabled));
  const target = request === "status" ? localReading : lists;
  refused = target;
  const before = target.read;
  here.otherModel = "another-model";
  expect((await api("GET", `/api/local-models/servers/${id}`)).status).toBe(200);
  await until("this window's request was refused", () => target.read > before);
  if (request === "status") await freshList();
  await expect.poll(() => Boolean(sendButton() && !sendButton()?.disabled) && !title().includes("Checking"), { timeout: 15_000 }).toBe(true);
  expect(title()).toContain(alias);
  expect(title()).not.toContain("this computer");
  await act(async () => { sendButton()!.click(); });
  await until("the message went out", () => here.prompts.some(prompt => prompt.includes("Still goes out")));
  await until("the turn settled", () => idle(bot));
}, 60_000);

it("a refused engine list after a change notice keeps the cloud warning beside Send", async () => {
  const alias = "helper:latest";
  here.model = alias;
  here.ollama = "cloud";
  const { id, bot } = await world(hereAt(), "house", { name: "Workshop", kind: "ollama" }, alias);
  const { title, line, sendButton } = lookAtChat(bot);
  await expect.poll(line, { timeout: 7_000 }).toContain("runs on ollama.com");
  await act(async () => { setComposerDraftText(`bot:${bot.id}:${bot.threadId}`, "Known destination"); });
  await until("the composer can send", () => Boolean(sendButton() && !sendButton()?.disabled));
  refused = lists;
  const before = lists.read, checks = localReading.started;
  here.otherModel = "another-model";
  expect((await api("GET", `/api/local-models/servers/${id}`)).status).toBe(200);
  await until("this window's list request was refused", () => lists.read > before);
  await until("the message box is open", () => Boolean(sendButton() && !sendButton()?.disabled));
  expect(localReading.started, "a known cloud destination needs no further check").toBe(checks);
  expect(line()).toContain("runs on ollama.com");
  expect(title()).toContain("runs on ollama.com");
}, 60_000);

it("a gateway that reorders the same model IDs does not restart the chat check", async () => {
  here.otherModel = "another-model";
  const { id, bot } = await world(hereAt(), "house", { name: "Workshop", kind: "openai" });
  const { title, sendButton } = lookAtChat(bot);
  await expect.poll(title).toContain(`Thread model: ${MODEL} · Workshop`);
  await act(async () => { setComposerDraftText(`bot:${bot.id}:${bot.threadId}`, "The order does not matter"); });
  await until("the composer can send", () => Boolean(sendButton() && !sendButton()?.disabled));
  const before = localReading.started;
  localReading.hold();
  here.reverseCatalog = true;
  expect((await api("GET", `/api/local-models/servers/${id}`)).body.status).toBe("running");
  expect((await api("PATCH", `/api/bots/${bot.id}`, { name: "Sable after reorder" })).status).toBe(200);
  await until("the chat received events through the reordered catalog", () => document.querySelector("[data-chat-header-name]")?.textContent === "Sable after reorder");
  expect.soft(localReading.started).toBe(before);
  expect.soft(sendButton()?.disabled).toBe(false);
  localReading.release();
}, 60_000);

it("opening the picker clears a failed read when the recovered server lists the model", async () => {
  const { id, bot } = await world(hereAt(), "house", { kind: "openai" });
  const { modelButton, title } = lookAtChat(bot);
  await expect.poll(title).toContain(`Thread model: ${MODEL} · ${hereAt()}`);
  here.discoveryOnline = false;
  expect((await api("GET", `/api/local-models/servers/${id}`)).body.status).toBe("not-answering");
  await expect.poll(title).toBe(`Thread model: ${MODEL} · local server unavailable`);
  here.discoveryOnline = true;
  await act(async () => { modelButton()!.click(); });
  const button = () => document.querySelector<HTMLButtonElement>('[title="Check for new models"]');
  await until("the picker's opening scan settled", () => Boolean(button() && !button()?.hasAttribute("aria-disabled")));
  expect(JSON.stringify((await api("GET", "/api/instances")).body)).toContain(bot.modelSelection.model);
  await expect.poll(title, { timeout: 7_000 }).toContain(`Thread model: ${MODEL} · ${hereAt()}`);
}, 60_000);

it("a non-resumable reconnect forgets the old address while checking an unlisted model", async () => {
  const startingReads = localReading.read;
  const { id, bot, title, line } = await lookAtUnlistedModel();
  await until("the original server's scoped reading arrived", () => localReading.read > startingReads);
  await expect.poll(title).toBe(`Thread model: ${MODEL} · ${hereAt()}`);
  const current = Events.open.at(-1)!;
  expect(current.resumed).toBe(false);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { name: "Sable connected" })).status).toBe(200);
  await until("the first stream has applied a numbered edit", () => document.querySelector("[data-chat-header-name]")?.textContent === "Sable connected");
  await act(async () => { window.dispatchEvent(new Event("offline")); });
  expect(current.controller.signal.aborted).toBe(true);

  away.listModels = false;
  const notices = Events.told.length;
  expect((await save(id, awayAt())).status).toBe(200);
  // Ordinary bot edits age out the original stream cursor while this window is offline.
  for (let n = 0; n <= SSE_REPLAY_MAX_ENTRIES; n++) {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { name: `Sable ${n}` })).status).toBe(200);
  }
  const catalogs = await Promise.all(["/api/instances?fresh=1", "/api/local-models"].map(path => api("GET", path)));
  for (const catalog of catalogs) {
    expect(catalog.status).toBe(200);
    expect(JSON.stringify(catalog.body)).not.toContain(bot.modelSelection.model);
  }
  localReading.hold();
  const before = lists.read;
  await act(async () => { window.dispatchEvent(new Event("online")); });
  await until("the server declined replay and the recovery list arrived", () => Events.open.at(-1) !== current && Events.open.at(-1)?.resumed === false && lists.read > before);
  expect(Events.told).toHaveLength(notices);
  expect(new URL(Events.open.at(-1)!.url, server.info.url).searchParams.get("since") ?? "").toMatch(/:\d+$/);
  expect(title()).toBe(`Thread model: ${MODEL} · Checking…`);
  expect(line()).toContain(`${MODEL} · Checking…`);
  await until("a current scoped reading is in flight", () => localReading.waiting > 0);
  localReading.release();
  await expect.poll(title).toBe(`Thread model: ${MODEL} · ${awayAt()}`);
  expect(line()).toContain(`${MODEL} · ${awayAt()}`);
  await send(bot, "after the reconnect");
  await until("the next message reached the LAN address", () => away.prompts.some(prompt => prompt.includes("after the reconnect")));
  await until("idle", () => idle(bot));
  expect(here.prompts).toEqual([]);
}, 60_000);

it("checking for new models clears a failed reading when the recovered server still omits the model", async () => {
  const { bot, title } = await lookAtUnlistedModel(false);
  await expect.poll(title).toBe(`Thread model: ${MODEL} · local server unavailable`);
  lists.release();
  await openPicker();
  const button = () => document.querySelector<HTMLButtonElement>('[title="Check for new models"]');
  await until("the picker's initial read settled", () => Boolean(button() && !button()?.hasAttribute("aria-disabled")));
  here.discoveryOnline = true;
  await act(async () => { button()!.click(); });
  await until("the explicit fleet check settled", () => Boolean(button() && !button()?.hasAttribute("aria-disabled")));
  expect(JSON.stringify((await api("GET", "/api/instances")).body)).not.toContain(bot.modelSelection.model);
  await expect.poll(title).toBe(`Thread model: ${MODEL} · ${hereAt()}`);
}, 60_000);

it("a server that was removed: the next message fails with the sentence and reaches no other service", async () => {
  const { id, bot } = await world(hereAt(), "paid");
  expect((await api("DELETE", `/api/local-models/servers/${id}`)).status).toBe(200);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "after the removal", threadId: bot.threadId });
  await until("it failed, or another service was asked", async () => paid.asked > 0 || JSON.stringify(sent.body).includes(GONE) || (await words(bot)).includes(GONE));
  expect(paid.prompts).toEqual([]);
  expect(here.prompts).toEqual([]);
}, 60_000);
it.skipIf(!posix)("a server that was removed: an engine with a sign-in of its own is not asked either", async () => {
  const { id, bot } = await world(hereAt(), "droidhouse");
  const log = join(server.info.dataDir, "droid.rpc");
  const asked = () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((line) => line.includes('"session/prompt"')).length : 0;
  const before = asked();
  expect((await api("DELETE", `/api/local-models/servers/${id}`)).status).toBe(200);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "after the removal", threadId: bot.threadId });
  await until("it failed, or the engine was asked", async () => asked() > before || JSON.stringify(sent.body).includes(GONE) || (await words(bot)).includes(GONE));
  expect(asked()).toBe(before);
}, 60_000);
it("a server that is removed during a reply: the reply fails with the sentence and reaches no other service", async () => {
  const { id, bot } = await world(hereAt(), "paid");
  here.hold(); here.wantsTool = true;
  await send(bot, "use a tool");
  await until("the reply has begun", () => here.asked === 1);
  expect((await api("DELETE", `/api/local-models/servers/${id}`)).status).toBe(200);
  here.release();
  await until("it failed, or another service was asked", async () => paid.asked > 0 || (await words(bot)).includes(GONE));
  expect(here.prompts).toHaveLength(1);
  expect(JSON.parse(here.prompts[0]!).tools.length).toBeGreaterThan(0);
  expect(paid.prompts).toEqual([]);
  await until("idle", () => idle(bot));
}, 60_000);

it("models and keys typed by hand into an engine's own home survive an edit and a removal", async () => {
  const folder = join(server.info.dataDir, "droid-home", ".factory"), settings = join(folder, "settings.json");
  const mine = [{ model: MODEL, displayName: "Mine", baseUrl: `http://${hereAt()}/v1`, apiKey: "typed-by-hand", provider: "generic-chat-completion-api" },
    { id: "custom:Mine-Too-0", model: "another-model", displayName: "Mine too", baseUrl: `http://${hereAt()}/v1`, apiKey: "typed-by-hand", provider: "generic-chat-completion-api" }];
  mkdirSync(folder, { recursive: true });
  writeFileSync(settings, JSON.stringify({ customModels: mine }));
  const kept = () => (JSON.parse(readFileSync(settings, "utf8")).customModels as { id?: string }[]).filter((entry) => !entry.id?.startsWith("custom:murage-"));
  const { id } = await world(hereAt(), "droidhouse");
  expect((await save(id, awayAt())).status).toBe(200);
  expect(kept()).toEqual(mine);
  expect((await save(id, hereAt())).status).toBe(200);
  expect((await api("DELETE", `/api/local-models/servers/${id}`)).status).toBe(200);
  expect(kept()).toEqual(mine);
}, 60_000);

it("a reader who is not the owner gets the model's name, and neither the name nor the address of a server", async () => {
  const folder = join(server.info.dataDir, "droid-home", ".factory");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "settings.json"), JSON.stringify({ customModels: [{ id: "custom:0", model: "plain-model", displayName: "plain-model on Cellar", baseUrl: "http://cellar.lan/v1", provider: "generic-chat-completion-api" }] }));
  const named = await world(awayAt()), unnamed = await world(hereAt(), "house", { kind: "openai" });
  const read = async (over?: Record<string, string>) => JSON.stringify((await api("GET", "/api/instances?fresh=1", undefined, over)).body);
  const owner = await read();
  for (const own of ["Workshop", hereAt(), "Cellar"]) expect(owner, own).toContain(own);
  const other = await read({});
  for (const { id } of [named, unnamed]) expect(other).toContain(`${id}::${MODEL}`);
  for (const own of ["Workshop", BOX, "127.0.0.1", "Cellar"]) expect(other, own).not.toContain(own);
  // and once a server is off the list, its last name does not come out either
  await api("DELETE", `/api/local-models/servers/${named.id}`);
  expect(JSON.stringify((await api("GET", "/api/instances", undefined, {})).body)).not.toContain("Workshop");
}, 60_000);
