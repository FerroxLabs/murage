// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Flux memory read-back (1.0.25), BOOTED server: an owner turn sent through the real HTTP route and the real dispatch
// (index.ts sendProjectUsageTurn) on a Flux-connection bot. The child's fetch is a stub standing in for Flux (no network,
// no real key). Turn 1 has no proven route, so no read header; its capture 2xx proves the route; turn 2 reads the SAME bot space.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const key = "sk-flux-read-boot-fixture-0000000000";
const wireFile = () => join(fixture.info.dataDir, "flux-wire.jsonl");
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
const wire = (): Array<{ kind: "chat" | "capture"; at?: number; url: string; headers: Record<string, string>; body: any }> =>
  existsSync(wireFile()) ? readFileSync(wireFile(), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.flux = { apiKey: ${JSON.stringify(key)}, memory: { spaces: true, external: true } }; // read-back is opt-in until Flux confirms the envelope
    // a second live engine: the openai-chat runtime (the production Flux path), pointed at the stubbed Flux host
    cfg.instances = { ...cfg.instances, fluxchat: { driver: 'openai-compat', displayName: 'Flux chat fixture', config: { url: 'https://api.fluxrouter.ai/v1', key: ${JSON.stringify(key)}, model: 'flux-fast' } } };
    fs.writeFileSync(file, JSON.stringify(cfg));
    const wire = path.join(process.env.MURAGE_DATA_DIR, 'flux-wire.jsonl');
    const stamps = path.join(process.env.MURAGE_DATA_DIR, 'flux-stamps.jsonl');
    // observe what the real dispatch (index.ts) hands the memory adapter, and what the adapter lets through to the engine
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/server/harness/memory-adapter.ts')) return loaded;
      const source = String(loaded.source);
      const a = 'const { memoryContext: bundled, ...turn } = input;', b = 'const memoryContext = input.engineCommand ? undefined : bundled;';
      if (!source.includes(a) || !source.includes(b)) throw new Error('read-back fixture anchor missing');
      return { ...loaded, source: source.replace(a, a + 'globalThis.__stamp = (where) => process.getBuiltinModule("node:fs").appendFileSync(' + JSON.stringify(stamps) + ', JSON.stringify({ where, spaces: where === "in" ? (input.fluxReadSpaces ?? null) : (turn.fluxReadSpaces ?? null), envelope: Boolean(turn.fluxMemory) }) + String.fromCharCode(10)); globalThis.__stamp("in");').replace(b, b + 'globalThis.__stamp("out");') };
    } });
    // the test flips the inject switch and the slow first token through files the child polls (process.env is read on every turn)
    const control = path.join(process.env.MURAGE_DATA_DIR, 'flux-inject.txt'), slow = path.join(process.env.MURAGE_DATA_DIR, 'flux-slow.txt');
    setInterval(() => { try { process.env.MURAGE_FLUX_MEMORY_INJECT = fs.readFileSync(control, 'utf8').trim(); } catch { /* not set */ } }, 50).unref();
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const req = typeof input === 'string' || input instanceof URL ? null : input;
      const url = new URL(req ? req.url : String(input));
      if (url.hostname === 'api.fluxrouter.ai' || url.hostname === 'fluxrouter.ai') {
        if (url.pathname === '/v1/memory/status') return Response.json({ status: 'on', account: 'a'.repeat(16) });
        const hdrs = Object.fromEntries(new Headers(init?.headers ?? req?.headers).entries());
        const text = init?.body ? String(init.body) : '';
        if (url.pathname === '/v1/chat/completions') {
          fs.appendFileSync(wire, JSON.stringify({ kind: 'chat', at: Date.now(), url: url.href, headers: hdrs, body: JSON.parse(text) }) + '\\n');
          // 429 memory_rate_limit on demand: flux-429.txt holds how many answers are refused ('always' for all), flux-429-after.txt the Retry-After
          const refuse = path.join(process.env.MURAGE_DATA_DIR, 'flux-429.txt'), after = path.join(process.env.MURAGE_DATA_DIR, 'flux-429-after.txt');
          if (fs.existsSync(refuse)) {
            const left = fs.readFileSync(refuse, 'utf8').trim();
            if (left === 'always' || Number(left) > 0) {
              if (left !== 'always') fs.writeFileSync(refuse, String(Number(left) - 1));
              return new Response(JSON.stringify({ error: { code: 'memory_rate_limit', message: 'memory read window full' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': fs.existsSync(after) ? fs.readFileSync(after, 'utf8').trim() : '1' } });
            }
          }
          if (fs.existsSync(slow) && hdrs['x-flux-memory-inject'] !== 'off') await new Promise(resolve => setTimeout(resolve, 2000));
          const sse = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Noted, your sister is Ana.' } }] }) + '\\n\\n' +
            'data: ' + JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }) + '\\n\\n' + 'data: [DONE]\\n\\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-flux-memory': 'flux' } });
        }
        if (url.pathname.startsWith('/v1/memory/')) {
          fs.appendFileSync(wire, JSON.stringify({ kind: 'capture', url: url.href, headers: hdrs, body: text ? JSON.parse(text) : null }) + '\\n');
          return Response.json({ source_id: 'src-boot' }, { status: 202 });
        }
        if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'flux-fast', object: 'model', owned_by: 'fixture' }] });
        return Response.json({ error: 'fixture endpoint unavailable' }, { status: 404 });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated read-back fixture');
    };
    // Exercise the driver contract with an explicitly stamped turn through the registry.
    const { FluxMemoryCapture } = await import(${JSON.stringify(new URL("./flux-memory-capture.ts", import.meta.url).href)});
    FluxMemoryCapture.prototype.prepareRecall = async function (turn) {
      const space = this.readSpace(turn);
      return space ? { fluxReadSpaces: [space] } : {};
    };
  ` });
  const proof = await api("GET", "/api/desktop-secret", undefined);
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 90_000);
afterAll(async () => { await fixture?.close(); });

const stamps = (): Array<{ where: "in" | "out"; spaces: string[] | null; envelope: boolean }> => {
  const file = join(fixture.info.dataDir, "flux-stamps.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};

it("an owner turn on a booted server is stamped with the space its capture proved, and a CLI engine sends no read space", async () => {
  const instances = (await api("GET", "/api/instances")).body.instances;
  const model = instances.find((item: any) => item.instanceId === "verification").models.options.find((m: any) => !m.id.includes("flux")).id;
  const made = await api("POST", "/api/bots", { name: "Read-back fixture", modelSelection: { instanceId: "verification", model } });
  expect(made.status).toBe(201);
  const bot = made.body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  const send = async (text: string, dispatches: number) => {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status).toBeLessThan(300);
    await expect.poll(() => stamps().filter(row => row.where === "in").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(dispatches);
  };
  await send("my sister is called Ana", 1);
  // turn 1: the route is not proven yet, so no read space; its capture 2xx then proves the route
  await expect.poll(() => wire().filter(row => row.kind === "capture").length, { timeout: 30_000 }).toBeGreaterThan(0);
  await send("what is my sister called", 2);
  await expect.poll(() => stamps().filter(row => row.where === "out").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  const rows = stamps();
  const captureUrl = wire().find(row => row.kind === "capture")!.url;
  const space = decodeURIComponent(new URL(captureUrl).pathname.split("/spaces/")[1]!.split("/")[0]!);
  expect(space).toMatch(/^bot:[0-9a-f]{64}$/);
  const ins = rows.filter(row => row.where === "in");
  expect(ins.length).toBeGreaterThanOrEqual(2);
  expect(ins[0]!.spaces).toBeNull();
  expect(ins[1]!.spaces).toEqual([space]);
  // fail closed: the CLI engine's adapter lets no read space or envelope through
  for (const row of rows.filter(row => row.where === "out")) { expect(row.spaces).toBeNull(); expect(row.envelope).toBe(false); }
}, 120_000);

// The production Flux path is the openai-chat runtime (a Flux connection), not the CLI fixture above: the same booted server and
// route, an openai-compat instance pointed at the stubbed Flux host, observed on the request it really sends.
// owner turns only: the memory extraction of an earlier owner line (server/memory/extract.ts, user content {"source": ...}) is a background chat
// on the same Flux connection, sent with inject off whenever its job runs; read as a turn it fails W5 (MurageMain intermittent, roomsend5 item 1)
const chats = () => wire().filter(row => row.kind === "chat" && !String(row.body?.messages?.at(-1)?.content ?? "").startsWith('{"source":'));
const setInject = async (value: "on" | "off") => { writeFileSync(join(fixture.info.dataDir, "flux-inject.txt"), value); await new Promise(resolve => setTimeout(resolve, 300)); };
const fluxBot = async (name: string) => {
  // a Flux connection (the provider bank) on the openai-chat engine: the production route a Flux owner's turn takes
  const listed = await api("GET", "/api/provider-connections");
  expect(listed.status, JSON.stringify(listed.body).slice(0, 300)).toBe(200);
  const connection = listed.body.connections.find((row: any) => row.preset === "flux");
  expect(connection, "flux connection").toBeTruthy();
  expect((await api("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
  const made = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "fluxchat", connectionId: connection.id, model: "flux-fast" } });
  expect(made.status, JSON.stringify(made.body).slice(0, 300)).toBe(201);
  await api("PATCH", `/api/bots/${made.body.bot.id}`, { computer: "off", browser: false, composio: false });
  return made.body.bot as { id: string; threadId: string };
};
const chatTurn = async (bot: { id: string; threadId: string }, text: string) => {
  const before = chats().length;
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
  expect(sent.status, JSON.stringify(sent.body).slice(0, 300)).toBeLessThan(300);
  await expect.poll(() => chats().length, { timeout: 60_000 }).toBeGreaterThan(before);
  return chats()[before]!;
};

it("W1: an openai-chat owner turn on a booted server sends x-flux-memory-read = the space its capture proved, with the envelope", async () => {
  const bot = await fluxBot("Read-back openai-chat fixture");
  const captured = wire().filter(row => row.kind === "capture").length;
  const first = await chatTurn(bot, "my sister is called Ana");
  expect(first.body.model).toBe("flux-fast");
  expect(first.headers["x-flux-memory-read"]).toBeUndefined();
  expect(first.body.metadata?.flux_memory).toBeUndefined();
  await expect.poll(() => wire().filter(row => row.kind === "capture").length, { timeout: 30_000 }).toBeGreaterThan(captured);
  const captureUrl = wire().filter(row => row.kind === "capture")[captured]!.url;
  const space = decodeURIComponent(new URL(captureUrl).pathname.split("/spaces/")[1]!.split("/")[0]!);
  expect(space).toMatch(/^bot:[0-9a-f]{64}$/);
  // the stub logs the capture before the client records its 2xx proof: the read header follows the proof, so turns repeat until it is sent
  let second = await chatTurn(bot, "what is my sister called");
  for (let i = 0; i < 20 && second.headers["x-flux-memory-read"] === undefined; i++) { await new Promise(resolve => setTimeout(resolve, 500)); second = await chatTurn(bot, "what is my sister called"); }
  expect(second.headers["x-flux-memory-read"]).toBe(space);
  expect(second.headers["x-flux-memory-inject"]).toBeUndefined();
  expect(second.body.metadata?.flux_memory?.enabled).toBe(true);
}, 120_000);

it("W5: first-token samples of real openai-chat turns open the breaker, and the next owner turn sends inject off and no read header", async () => {
  const bot = await fluxBot("Breaker openai-chat fixture");
  await chatTurn(bot, "warm up one");
  // baseline: inject-off turns are fast
  await setInject("off");
  for (let i = 0; i < 6; i++) expect((await chatTurn(bot, `baseline ${i}`)).headers["x-flux-memory-inject"]).toBe("off");
  // inject-on turns now take two seconds to the first token, over the window of 20
  await setInject("on");
  writeFileSync(join(fixture.info.dataDir, "flux-slow.txt"), "1");
  for (let i = 0; i < 20; i++) {
    expect((await chatTurn(bot, `slow ${i}`)).headers["x-flux-memory-inject"]).toBeUndefined();
  }
  rmSync(join(fixture.info.dataDir, "flux-slow.txt"));
  await expect.poll(async () => (await chatTurn(bot, "after the window")).headers["x-flux-memory-inject"], { timeout: 30_000 }).toBe("off");
  const open = chats().at(-1)!;
  expect(open.headers["x-flux-memory-read"]).toBeUndefined();
}, 400_000);
