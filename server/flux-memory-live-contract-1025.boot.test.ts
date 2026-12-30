// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Flux memory read-back on the LIVE Flux contract (MAIN-RULING board :12391, answering CONTRACT-REQ :10208). Owners: Murage side =
// q1025-fluxread; Flux side = FluxMain. BOOTED server: owner turns go through POST /api/bots/:id/messages, the real dispatch and the
// openai-chat driver on a Flux connection. The child's fetch stands in for Flux with recorded Flux answers (shapes from Flux's
// router_binding.py / router_integration.py): a stream receipt chunk with and without memory_injected, a 409 memory refusal, a 422
// envelope refusal. Murage's own recall for each turn is a fixture bundle handed to the memory adapter (the input, not the decision).
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const key = "sk-flux-live-contract-fixture-000000";
const LOCAL_RECALL = "murage-local-recall-fixture";
const wireFile = () => join(fixture.info.dataDir, "flux-wire.jsonl");
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
const wire = (): Array<{ kind: "chat" | "capture"; url: string; headers: Record<string, string>; body: any }> =>
  existsSync(wireFile()) ? readFileSync(wireFile(), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
const control = (name: string, value: string | null) => {
  const file = join(fixture.info.dataDir, name);
  if (value === null) rmSync(file, { force: true }); else writeFileSync(file, value);
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const dir = process.env.MURAGE_DATA_DIR, file = path.join(dir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.flux = { apiKey: ${JSON.stringify(key)}, memory: { spaces: true, external: true } };
    cfg.instances = { ...cfg.instances, fluxchat: { driver: 'openai-compat', displayName: 'Flux chat fixture', config: { url: 'https://api.fluxrouter.ai/v1', key: ${JSON.stringify(key)}, model: 'flux-fast' } } };
    fs.writeFileSync(file, JSON.stringify(cfg));
    const wire = path.join(dir, 'flux-wire.jsonl');
    // Murage's own recall for every turn, replacing the real bundle with a fresh, marked text each turn (so the adapter delivers it
    // whenever it decides to keep it, and the witness can see it on the wire)
    const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/server/harness/memory-adapter.ts')) return loaded;
      const source = String(loaded.source);
      const a = 'const { memoryContext: bundled, ...turn } = input;';
      if (!source.includes(a)) throw new Error('live-contract fixture anchor missing');
      const bundle = 'input = { ...input, memoryContext: { text: "<remembered-context>\\\\n- m1 ${LOCAL_RECALL} " + (globalThis.__recallNo = (globalThis.__recallNo ?? 0) + 1) + "\\\\n</remembered-context>", bundleId: "bundle-fixture-" + globalThis.__recallNo, policyRevision: 0, deletionEpoch: 0, recordVersions: [], sourceVersions: [] } };';
      return { ...loaded, source: source.replace(a, bundle + a) };
    } });
    const ctl = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8').trim(); } catch { return ''; } };
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const req = typeof input === 'string' || input instanceof URL ? null : input;
      const url = new URL(req ? req.url : String(input));
      if (url.hostname === 'api.fluxrouter.ai' || url.hostname === 'fluxrouter.ai') {
        if (url.pathname === '/v1/memory/status') return Response.json({ status: 'on', account: 'a'.repeat(16) });
        const hdrs = Object.fromEntries(new Headers(init?.headers ?? req?.headers).entries());
        const text = init?.body ? String(init.body) : '';
        if (url.pathname === '/v1/chat/completions') {
          const body = JSON.parse(text);
          fs.appendFileSync(wire, JSON.stringify({ kind: 'chat', url: url.href, headers: hdrs, body }) + '\\n');
          const envelope = body.metadata?.flux_memory;
          const json = (status, code) => new Response(JSON.stringify({ error: { message: code, type: 'invalid_request_error', param: null, code } }), { status, headers: { 'content-type': 'application/json' } });
          // recorded Flux refusals: only a request that carries the memory envelope can draw them. flux-429.txt: how many requests get a
          // memory_rate_limit 429 (Retry-After 1) before the others are answered
          if (envelope && Number(ctl('flux-429.txt')) > 0) {
            fs.writeFileSync(path.join(dir, 'flux-429.txt'), String(Number(ctl('flux-429.txt')) - 1));
            return new Response(JSON.stringify({ error: { message: 'memory read window full', type: 'rate_limit_error', param: null, code: 'memory_rate_limit' } }), { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '1' } });
          }
          if (envelope && ctl('flux-409.txt')) return json(409, ctl('flux-409.txt'));
          // a tool round first (flux-tool.txt), then a 422 on the request that carries its result (flux-422-after-tool.txt)
          const tooled = Array.isArray(body.messages) && body.messages.some(m => m && m.role === 'tool');
          if (envelope && tooled && ctl('flux-422-after-tool.txt')) return json(422, ctl('flux-422-after-tool.txt'));
          if (ctl('flux-tool.txt') && !tooled && Array.isArray(body.tools) && body.tools.length) {
            const named = body.tools.map(t => t && t.function && t.function.name).filter(Boolean);
            const name = named.includes('thread_search') ? 'thread_search' : named[0];
            const call = 'data: ' + JSON.stringify({ id: 'c0', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_fixture_1', type: 'function', function: { name, arguments: JSON.stringify({ query: 'sister' }) } }] } }] }) + '\\n\\n' +
              'data: ' + JSON.stringify({ id: 'c0', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }) + '\\n\\n' + 'data: [DONE]\\n\\n';
            return new Response(call, { status: 200, headers: { 'content-type': 'text/event-stream' } });
          }
          if (envelope && ctl('flux-422.txt')) return json(422, ctl('flux-422.txt'));
          const receipt = ctl('flux-receipt.txt');
          const rows = receipt === 'recall' ? [{ status: 'memory_injected' }, { status: 'captured', operation_id: 'op-fixture' }] : [{ status: 'no_memory' }];
          const sse = 'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Noted, your sister is Ana.' } }] }) + '\\n\\n' +
            'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }) + '\\n\\n' +
            (envelope && receipt ? 'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [], flux_memory: { status: 'completed', receipts: rows } }) + '\\n\\n' : '') +
            'data: [DONE]\\n\\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.pathname.startsWith('/v1/memory/')) {
          fs.appendFileSync(wire, JSON.stringify({ kind: 'capture', url: url.href, headers: hdrs, body: text ? JSON.parse(text) : null }) + '\\n');
          return Response.json({ source_id: 'src-boot' }, { status: 202 });
        }
        if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'flux-fast', object: 'model', owned_by: 'fixture' }] });
        return Response.json({ error: 'fixture endpoint unavailable' }, { status: 404 });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated live-contract fixture');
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

// Murage's own memory learning (drivers/cli-memory-learning.ts, usageFeature "memory") runs on the bot's Flux engine after a turn's
// first answer (H76 eb67dde69f8): its background requests land on the same wire between the owner's turns. The witnesses read the
// owner's turn requests only; learning's own rows are held to background off/off (W13).
const learning = () => wire().filter(row => row.kind === "chat" && row.headers["x-flux-feature"] === "memory");
const chats = () => wire().filter(row => row.kind === "chat" && row.headers["x-flux-feature"] !== "memory");
const botRows = async (bot: { threadId: string }) => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages ?? []) as any[];
const answers = async (bot: { threadId: string }) => (await botRows(bot)).filter(m => /Noted, your sister is Ana\./.test(String(m.text ?? ""))).length;
const fluxBot = async (name: string) => {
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
/** One answered owner turn; returns the first chat request it sent. */
const turn = async (bot: { id: string; threadId: string }, text: string) => {
  const before = chats().length, answered = await answers(bot);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
  expect(sent.status, JSON.stringify(sent.body).slice(0, 300)).toBeLessThan(300);
  await expect.poll(() => answers(bot), { timeout: 60_000 }).toBeGreaterThan(answered);
  return chats()[before]!;
};
const reset = () => { control("flux-tool.txt", null); control("flux-422-after-tool.txt", null); control("flux-429.txt", null); control("flux-409.txt", null); control("flux-422.txt", null); control("flux-receipt.txt", null); };
/** A Flux bot whose capture proved its read space: its next turns carry the read header and the envelope. */
const provenBot = async (name: string) => {
  reset();
  const bot = await fluxBot(name);
  await turn(bot, "my sister is called Ana");
  let space = "";
  await expect.poll(async () => { space = (await turn(bot, "probe the read header")).headers["x-flux-memory-read"] ?? ""; return space; }, { timeout: 60_000, interval: 500 }).toMatch(/^bot:[0-9a-f]{64}$/);
  return { bot, space };
};
const newestUser = (row: { body: any }) => {
  const messages = row.body.messages as Array<{ role: string }>;
  let index = -1;
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === "user") { index = i; break; }
  return { index, text: JSON.stringify(messages[index]) };
};

it("W13: the envelope is the live one: enabled, the turn's request_id, the newest user message's index, required:false, and nothing else", async () => {
  const { bot, space } = await provenBot("Live envelope fixture");
  const row = await turn(bot, "what is my sister called");
  expect(row.headers["x-flux-memory-read"]).toBe(space);
  const { index } = newestUser(row);
  expect(index).toBeGreaterThanOrEqual(0);
  expect(row.body.metadata?.flux_memory).toEqual({ enabled: true, request_id: expect.stringMatching(/^\S{1,256}$/), new_message_indices: [index], required: false });
  for (const background of learning()) {
    expect(background.headers["x-flux-memory-read"], "memory learning never reads the bot's Flux space").toBeUndefined();
    expect(background.headers["x-flux-memory-inject"], "memory learning is inject off").toBe("off");
    expect(background.body.metadata?.flux_memory, "memory learning carries no envelope").toBeUndefined();
  }
}, 240_000);

const lastSource = async () => (await api("GET", "/api/memory/flux-memory")).body.last?.source as string | undefined;

it("W14: fallback is fail-closed and the receipt is read: Murage's own recall stays on every turn (after a no-recall receipt, after a memory_injected receipt), and each receipt is recorded", async () => {
  const { bot } = await provenBot("Receipt fallback fixture");
  control("flux-receipt.txt", "none");
  const afterNone = await turn(bot, "what is my sister called");
  expect(afterNone.headers["x-flux-memory-read"], "an envelope turn (the read header goes only with the envelope)").toMatch(/^bot:/);
  expect(newestUser(afterNone).text, "Murage's recall stays in the prompt of an envelope turn").toContain(LOCAL_RECALL);
  await expect.poll(lastSource, { timeout: 30_000 }).toBe("none");
  control("flux-receipt.txt", "recall");
  await turn(bot, "turn answered with Flux recall");
  await expect.poll(lastSource, { timeout: 30_000 }).toBe("flux");
  control("flux-receipt.txt", "none");
  const afterRecall = await turn(bot, "what is my sister called again");
  expect(newestUser(afterRecall).text, "a memory_injected receipt never takes Murage's recall off a later turn Flux may not recall on").toContain(LOCAL_RECALL);
  expect(afterRecall.body.messages.filter((m: { content?: unknown }) => JSON.stringify(m).includes(LOCAL_RECALL)).length, "Murage's recall is in the prompt once").toBe(1);
}, 300_000);

const REFUSALS_409: Array<[string, RegExp]> = [
  ["memory_account_not_enabled", /Flux code memory_account_not_enabled: Flux memory is not switched on for this Flux account/],
  ["memory_consent_disabled", /Flux code memory_consent_disabled: Flux memory is switched off in this Flux account's settings/],
  ["key_bound_to_other_principal", /Flux code key_bound_to_other_principal: this Flux key belongs to another Flux account/],
];
it("W15: a recorded Flux 409 memory refusal (each code) ends the turn in a plain line naming the code, with no retry", async () => {
  for (const [code, words] of REFUSALS_409) {
    const { bot } = await provenBot(`Memory 409 fixture ${code}`);
    const before = chats().length;
    control("flux-409.txt", code);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId })).status).toBeLessThan(300);
    const line = async () => (await botRows(bot)).filter(m => words.test(`${m.text ?? ""} ${m.tool?.name ?? ""}`));
    await expect.poll(async () => (await line()).length, { timeout: 90_000, message: code }).toBeGreaterThan(0);
    await new Promise(resolve => setTimeout(resolve, 3000));
    expect(chats().length - before, `a 409 ${code} is never sent again`).toBe(1);
    control("flux-409.txt", null);
  }
}, 600_000);

it("W16: a recorded Flux 422 on the envelope sends the request once more without the envelope or the read header, and the turn is answered", async () => {
  const { bot, space } = await provenBot("Envelope 422 fixture");
  const before = chats().length, answered = await answers(bot);
  control("flux-422.txt", "memory_ingress_invalid");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(() => answers(bot), { timeout: 90_000 }).toBeGreaterThan(answered);
  const sent = chats().slice(before);
  expect(sent.length).toBe(2);
  expect(sent[0]!.headers["x-flux-memory-read"]).toBe(space);
  expect(sent[0]!.body.metadata?.flux_memory?.enabled).toBe(true);
  expect(sent[1]!.headers["x-flux-memory-read"]).toBeUndefined();
  expect(sent[1]!.body.metadata?.flux_memory).toBeUndefined();
  control("flux-422.txt", null);
}, 300_000);

it("W17: a 422 after a memory_rate_limit 429: the resend without the envelope is still made (the 429 pin gives way) and the turn is answered", async () => {
  const { bot, space } = await provenBot("Envelope 429 then 422 fixture");
  const before = chats().length, answered = await answers(bot);
  control("flux-429.txt", "1");
  control("flux-422.txt", "memory_ingress_invalid");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(() => answers(bot), { timeout: 90_000 }).toBeGreaterThan(answered);
  const sent = chats().slice(before);
  expect(sent.length).toBe(3);
  expect(sent[1]!.headers["x-flux-memory-read"]).toBe(space);
  expect(sent[2]!.body.metadata?.flux_memory).toBeUndefined();
  expect(newestUser(sent[2]!).text, "the resend keeps Murage's recall").toContain(LOCAL_RECALL);
  control("flux-422.txt", null);
}, 300_000);

it("W18: a 422 after two memory_rate_limit 429s (the turn's retries spent) is still resent without the envelope, and the turn is answered", async () => {
  const { bot } = await provenBot("Envelope 429 429 422 fixture");
  const before = chats().length, answered = await answers(bot);
  control("flux-429.txt", "2");
  control("flux-422.txt", "memory_ingress_invalid");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "what is my sister called", threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(() => answers(bot), { timeout: 90_000 }).toBeGreaterThan(answered);
  const sent = chats().slice(before);
  expect(sent.length).toBe(4);
  expect(sent[3]!.body.metadata?.flux_memory).toBeUndefined();
  control("flux-422.txt", null);
}, 300_000);

it("W19: a 422 on the request after a tool round (the turn's retries closed by the tool call) is still resent without the envelope, and the turn is answered", async () => {
  const { bot } = await provenBot("Envelope tool round 422 fixture");
  const before = chats().length, answered = await answers(bot);
  control("flux-tool.txt", "1");
  control("flux-422-after-tool.txt", "memory_new_turns_invalid");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "search for my sister", threadId: bot.threadId })).status).toBeLessThan(300);
  await expect.poll(() => answers(bot), { timeout: 90_000 }).toBeGreaterThan(answered);
  const sent = chats().slice(before);
  const tooled = (row: { body: any }) => (row.body.messages as Array<{ role: string }>).some(m => m.role === "tool");
  const refused = sent.findIndex(row => tooled(row) && row.body.metadata?.flux_memory?.enabled === true);
  expect(refused, "the request after the tool round carried the envelope and drew the 422").toBeGreaterThan(0);
  expect(sent[refused + 1]?.body.metadata?.flux_memory, "the resend of that request has no envelope").toBeUndefined();
  expect(tooled(sent[refused + 1]!)).toBe(true);
  control("flux-tool.txt", null); control("flux-422-after-tool.txt", null);
}, 300_000);
