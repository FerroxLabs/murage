// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Flux read-back 429 (1.0.25), BOOTED server: a Flux-connection bot's owner turn through the real HTTP route, the openai-chat driver and
// its retry loop. The stubbed Flux answers 429 memory_rate_limit on demand. Its own file and server: the first-token breaker of the
// read-back file would otherwise carry its open state into these turns.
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
    // Learning waits while the computer is overloaded (system-load.ts, owner-first.ts): on a shared test box that held W6's background
    // extraction past its 30 s. Box load is not under test here, so the sampler never starts (as memory/testing/b34-extractor-adapter.ts).
    const { systemLoad } = await import(${JSON.stringify(new URL("./system-load.ts", import.meta.url).href)}); systemLoad.start = () => {};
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
    const spacesControl = path.join(process.env.MURAGE_DATA_DIR, 'flux-spaces.txt');
    setInterval(() => { try { process.env.MURAGE_FLUX_MEMORY_SPACES = fs.readFileSync(spacesControl, 'utf8').trim(); } catch { /* not set */ } }, 50).unref();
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
          // the switch refuses the turn's own requests only: a background memory extraction (x-flux-feature: memory) trailing the last
          // answered line would otherwise take the one armed 429, and the turn under test would never be refused (b456 full run)
          if (fs.existsSync(refuse) && hdrs['x-flux-feature'] !== 'memory') {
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
    const prepare = FluxMemoryCapture.prototype.prepareRecall;
    FluxMemoryCapture.prototype.prepareRecall = async function (turn, ...args) {
      if (process.env.MURAGE_FLUX_MEMORY_INJECT === 'off') return prepare.call(this, turn, ...args);
      const space = this.readSpace(turn);
      return space ? { fluxReadSpaces: [space] } : {};
    };
  ` });
  const proof = await api("GET", "/api/desktop-secret", undefined);
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 90_000);
afterAll(async () => { await fixture?.close(); });

const setInject = async (value: "on" | "off") => { writeFileSync(join(fixture.info.dataDir, "flux-inject.txt"), value); await new Promise(resolve => setTimeout(resolve, 300)); };
const setSpaces = async (value: "on" | "off") => { writeFileSync(join(fixture.info.dataDir, "flux-spaces.txt"), value); await new Promise(resolve => setTimeout(resolve, 300)); };
const chats = () => wire().filter(row => row.kind === "chat");
// Each answered owner line is followed, a few hundred ms later, by the background memory extraction of that line on the same
// /chat/completions (memory/extract.ts, x-flux-feature: memory). It is not a request of the turn under test, so it never counts as one:
// a trailing extraction counted as "refused" paired the wrong two requests (b456 full run, 579 ms).
const turnChats = () => chats().filter(row => row.headers["x-flux-feature"] !== "memory");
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
  const before = turnChats().length;
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
  expect(sent.status, JSON.stringify(sent.body).slice(0, 300)).toBeLessThan(300);
  await expect.poll(() => turnChats().length, { timeout: 60_000 }).toBeGreaterThan(before);
  return turnChats()[before]!;
};


// MAIN 2026-11-28T22:43Z / Fable H1: a read-back 429 memory_rate_limit on the real chat route. The Retry-After Flux names is waited out
// (bounded), every resend still carries the read header and envelope (a 429 is never "no memories"), and a window that stays full ends
// in a plain owner line. Entry: POST /api/bots/:id/messages on a booted server, the openai-chat driver's retry loop.
const arm = (refused: string, retryAfter: string) => {
  writeFileSync(join(fixture.info.dataDir, "flux-429-after.txt"), retryAfter);
  writeFileSync(join(fixture.info.dataDir, "flux-429.txt"), refused);
};
const disarm = () => rmSync(join(fixture.info.dataDir, "flux-429.txt"), { force: true });
const provenBot = async (name: string) => {
  disarm(); // a witness that failed mid-way must not leave the window refused for the next one
  const bot = await fluxBot(name);
  await chatTurn(bot, "my sister is called Ana");
  // the capture 2xx proves the route a moment after the turn; earlier fixtures' captures may still trail, so wait on this bot's own header
  let space = "";
  await expect.poll(async () => { space = (await chatTurn(bot, "probe the read header")).headers["x-flux-memory-read"] ?? ""; return space; }, { timeout: 60_000, interval: 500 }).toMatch(/^bot:[0-9a-f]{64}$/);
  return { bot, space };
};
const botRows = async (bot: { threadId: string }) => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages ?? []) as any[];

it("W6 (control: the shared retry already waited a named Retry-After): a read-back 429 waits out the Retry-After Flux named, resends with the read header and envelope, and the turn is answered", async () => {
  // Forced order (the b456 full run): the first line's extraction has landed, the one probe's request carries the read header, and
  // the probe's own extraction arrives after the 429 is armed and before the turn under test is sent.
  disarm();
  const bot = await fluxBot("Read 429 retry fixture");
  await chatTurn(bot, "my sister is called Ana");
  await expect.poll(() => chats().some(row => row.headers["x-flux-feature"] === "memory" && JSON.stringify(row.body).includes("my sister is called Ana")), { timeout: 30_000 }).toBe(true);
  const space = (await chatTurn(bot, "probe the read header")).headers["x-flux-memory-read"] ?? "";
  expect(space).toMatch(/^bot:[0-9a-f]{64}$/);
  const before = turnChats().length;
  arm("1", "3");
  await expect.poll(() => chats().some(row => row.headers["x-flux-feature"] === "memory" && JSON.stringify(row.body).includes("probe the read header")), { timeout: 30_000 }).toBe(true);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId });
  expect(sent.status).toBeLessThan(300);
  await expect.poll(() => turnChats().length, { timeout: 60_000 }).toBeGreaterThanOrEqual(before + 2);
  disarm();
  const [refused, resent] = turnChats().slice(before, before + 2);
  expect(resent!.at! - refused!.at!, "the Retry-After of 3 s is waited out").toBeGreaterThanOrEqual(2_900);
  for (const row of [refused!, resent!]) {
    expect(row.headers["x-flux-memory-read"]).toBe(space);
    expect(row.body.metadata?.flux_memory?.enabled).toBe(true);
  }
  await expect.poll(async () => (await botRows(bot)).some(m => m.role === "bot" && /Noted, your sister is Ana/.test(m.text ?? "")), { timeout: 30_000 }).toBe(true);
}, 150_000);

it("W7: a read-back window that stays full ends in the plain Flux memory line after bounded resends, none without the read header", async () => {
  const { bot, space } = await provenBot("Read 429 exhausted fixture");
  const before = turnChats().length;
  arm("always", "1");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId })).status).toBeLessThan(300);
  const busy = async () => (await botRows(bot)).filter(m => /Flux memory is busy right now/.test(`${m.text ?? ""} ${m.tool?.name ?? ""}`));
  await expect.poll(async () => (await busy()).length, { timeout: 90_000 }).toBeGreaterThan(0);
  disarm();
  const sentRows = turnChats().slice(before);
  expect(sentRows).toHaveLength(3);
  for (const row of sentRows) { expect(row.headers["x-flux-memory-read"]).toBe(space); expect(row.body.metadata?.flux_memory?.enabled).toBe(true); }
  expect(sentRows[1]!.at! - sentRows[0]!.at!).toBeGreaterThanOrEqual(900);
  expect((await botRows(bot)).some(m => m.role === "bot" && /Noted, your sister is Ana/.test(m.text ?? "") && m.createdAt > sentRows[0]!.at!)).toBe(false);
}, 150_000);

it("W8: a Retry-After longer than the bound is not waited for: one request, then the plain line", async () => {
  const { bot } = await provenBot("Read 429 too long fixture");
  const before = turnChats().length;
  arm("always", "120");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(() => turnChats().length - before, { timeout: 30_000 }).toBe(1);
  // past the shared 1-3 s backoff: a resend would be on the wire by now
  await new Promise(resolve => setTimeout(resolve, 5_000));
  expect(turnChats().length - before, "no resend after a Retry-After over the bound").toBe(1);
  const busy = async () => (await botRows(bot)).filter(m => /Flux memory is busy right now/.test(`${m.text ?? ""} ${m.tool?.name ?? ""}`));
  await expect.poll(async () => (await busy()).length, { timeout: 60_000 }).toBeGreaterThan(0);
  disarm();
}, 120_000);

it("W9: memory turned off during the Retry-After wait: the resend is never made without the envelope, the plain line ends the turn", async () => {
  const { bot } = await provenBot("Read 429 memory off fixture");
  const before = turnChats().length;
  arm("1", "3");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(() => turnChats().length - before, { timeout: 30_000 }).toBe(1);
  await setInject("off"); // the resend is due in about 3 s
  const busy = async () => (await botRows(bot)).filter(m => /Flux memory is busy right now/.test(`${m.text ?? ""} ${m.tool?.name ?? ""}`));
  await expect.poll(async () => turnChats().length - before >= 2 || (await busy()).length > 0, { timeout: 60_000 }).toBe(true);
  await setInject("on");
  disarm();
  expect(turnChats().length - before, "no request without the memory envelope").toBe(1);
  expect((await busy()).length).toBeGreaterThan(0);
}, 120_000);

it("W10: Spaces turned off during the Retry-After wait: the resend (envelope kept, read header gone) is never made, the plain line ends the turn", async () => {
  const { bot } = await provenBot("Read 429 spaces off fixture");
  const before = turnChats().length;
  arm("1", "3");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(() => turnChats().length - before, { timeout: 30_000 }).toBe(1);
  await setSpaces("off"); // the resend is due in about 3 s: it would keep the envelope and lose the read header
  const busy = async () => (await botRows(bot)).filter(m => /Flux memory is busy right now/.test(`${m.text ?? ""} ${m.tool?.name ?? ""}`));
  await expect.poll(async () => turnChats().length - before >= 2 || (await busy()).length > 0, { timeout: 60_000 }).toBe(true);
  await setSpaces("on");
  disarm();
  expect(turnChats().length - before, "no request without the read header").toBe(1);
  expect((await busy()).length).toBeGreaterThan(0);
}, 120_000);

// FABLE 14b5bbcb1f M1: the owner sees ONE line for an ended memory window, never the generic "request limit reached" provider card beside it.
it("W11: an ended read-back window stores the Flux memory line with no provider card on the row", async () => {
  const { bot } = await provenBot("Read 429 no card fixture");
  const before = turnChats().length;
  arm("always", "120"); // over the bound: ends at once
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(() => turnChats().length - before, { timeout: 30_000 }).toBe(1);
  const busy = async () => (await botRows(bot)).filter(m => /Flux memory is busy right now/.test(`${m.text ?? ""} ${m.tool?.name ?? ""}`));
  await expect.poll(async () => (await busy()).length, { timeout: 60_000 }).toBeGreaterThan(0);
  disarm();
  const rows = await busy();
  expect(rows.map(m => m.tool?.providerError), "no generic rate-limit card next to the memory line").toEqual(rows.map(() => undefined));
}, 120_000);

// FABLE 14b5bbcb1f M2: a 429 for a request that carried no envelope is resent as a plain retry; the envelope pin only guards a request that had one.
it("W12: memory off for the whole turn: a memory_rate_limit 429 is waited out and the resend goes out and is answered", async () => {
  const { bot } = await provenBot("Read 429 no envelope fixture");
  await setInject("off");
  try {
    const before = turnChats().length;
    const answered = async () => (await botRows(bot)).filter(m => m.role === "bot" && /Noted, your sister is Ana/.test(m.text ?? "")).length;
    const answersBefore = await answered();
    arm("1", "1");
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called now", threadId: bot.threadId })).status).toBeLessThan(300);
    await expect.poll(() => turnChats().length - before, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
    disarm();
    const [refused, resent] = turnChats().slice(before, before + 2);
    expect([refused, resent].map(row => row!.headers["x-flux-memory-read"])).toEqual([undefined, undefined]);
    expect(refused!.body.metadata?.flux_memory?.enabled, "the refused request carried no envelope").not.toBe(true);
    expect(resent!.body.metadata?.flux_memory?.enabled, "the resend carries none either").not.toBe(true);
    await expect.poll(answered, { timeout: 30_000 }).toBe(answersBefore + 1);
  } finally { await setInject("on"); disarm(); }
}, 150_000);
