// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Capture-side Flux 409 (MAIN-RULING board :12391 (1) and :12481, Astra :12459). Owners: Murage side = q1025-fluxread; Flux side =
// FluxMain. A BOOTED server per code: an owner turn on a Flux bot goes through POST /api/bots/:id/messages, the real capture worker
// POSTs the turn to Flux Memory, the child's fetch answers it with a recorded Flux 409 body, and the owner reads the result at
// GET /api/memory/flux-memory (the route Settings reads). The owner line must name the Flux code in plain words (code first).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const key = "sk-flux-capture-409-fixture-000000";
const CASES: Array<[string, RegExp]> = [
  ["memory_account_not_enabled", /^Flux code memory_account_not_enabled: Flux memory is not switched on for this Flux account/],
  ["memory_consent_disabled", /^Flux code memory_consent_disabled: Flux memory is switched off in this Flux account's settings/],
  ["key_unenrolled_no_auto_reenroll", /^Flux code key_unenrolled_no_auto_reenroll: /],
  ["key_bound_to_other_principal", /^Flux code key_bound_to_other_principal: this Flux key belongs to another Flux account, so 1 bot is not saved there\. Murage's own memory keeps working\.$/],
  ["memory_thread_forgotten", /^Flux code memory_thread_forgotten: Flux has forgotten 1 conversation, so new turns of it are not saved there\. Murage's own memory keeps working\.$/],
  ["memory_something_new", /^Flux code memory_something_new: /],
];

it.each(CASES)("W20: a capture 409 %s reaches the owner as a plain line naming the Flux code, and capture is not retried", async (code, words) => {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const dir = process.env.MURAGE_DATA_DIR, file = path.join(dir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.flux = { apiKey: ${JSON.stringify(key)}, memory: { spaces: true, external: true } };
    cfg.instances = { ...cfg.instances, fluxchat: { driver: 'openai-compat', displayName: 'Flux chat fixture', config: { url: 'https://api.fluxrouter.ai/v1', key: ${JSON.stringify(key)}, model: 'flux-fast' } } };
    fs.writeFileSync(file, JSON.stringify(cfg));
    const wire = path.join(dir, 'flux-wire.jsonl');
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const req = typeof input === 'string' || input instanceof URL ? null : input;
      const url = new URL(req ? req.url : String(input));
      if (url.hostname === 'api.fluxrouter.ai' || url.hostname === 'fluxrouter.ai') {
        if (url.pathname === '/v1/chat/completions') {
          const sse = 'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Noted, your sister is Ana.' } }] }) + '\\n\\n' +
            'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }) + '\\n\\n' + 'data: [DONE]\\n\\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.pathname.startsWith('/v1/memory/')) {
          fs.appendFileSync(wire, JSON.stringify({ kind: 'capture' }) + '\\n');
          return new Response(JSON.stringify({ error: { message: 'refused', type: 'invalid_request_error', param: null, code: ${JSON.stringify(code)} } }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'flux-fast', object: 'model', owned_by: 'fixture' }] });
        return Response.json({ error: 'fixture endpoint unavailable' }, { status: 404 });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated capture-409 fixture');
    };
  ` });
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    const listed = await api("GET", "/api/provider-connections");
    const connection = listed.body.connections.find((row: any) => row.preset === "flux");
    expect(connection, "flux connection").toBeTruthy();
    expect((await api("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
    const made = await api("POST", "/api/bots", { name: "Capture 409 fixture", modelSelection: { instanceId: "fluxchat", connectionId: connection.id, model: "flux-fast" } });
    expect(made.status).toBe(201);
    const bot = made.body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const wireFile = join(fixture.info.dataDir, "flux-wire.jsonl");
    const captures = () => existsSync(wireFile) ? readFileSync(wireFile, "utf8").split("\n").filter(Boolean).length : 0;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "my sister is called Ana", threadId: bot.threadId })).status).toBeLessThan(300);
    await expect.poll(captures, { timeout: 60_000 }).toBeGreaterThan(0);
    // key_bound_to_other_principal switches off the bot's space (Settings: spaceBoundText); every other code switches the key off (keyOff.text)
    const bound = code === "key_bound_to_other_principal", forgotten = code === "memory_thread_forgotten";
    const field = bound ? "spaceBoundText" : forgotten ? "threadForgottenText" : null;
    // the ledger write follows the 409 answer: wait for it where the base shows something (a key-off row), settle where it shows nothing
    const read = async () => (await api("GET", "/api/memory/flux-memory")).body;
    if (!field) await expect.poll(async () => (await read()).keyOff != null, { timeout: 30_000 }).toBe(true);
    else await new Promise(resolve => setTimeout(resolve, 4000));
    const state = await read();
    const line = String(field ? state[field] ?? "" : state.keyOff?.text ?? "");
    expect(line, `owner line for capture 409 ${code}`).toMatch(words);
    if (!field) expect(line, "the line says the turns are not saved and Murage's own memory keeps working").toMatch(/not saved there\. Murage's own memory keeps working\.$/);
    await new Promise(resolve => setTimeout(resolve, 2000));
    expect(captures(), "the first capture drew the 409 and was not retried").toBe(1);
    // not retried: a second turn sends no further capture while the key is off
    const sent = captures();
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "and my brother is Ben", threadId: bot.threadId })).status).toBeLessThan(300);
    await new Promise(resolve => setTimeout(resolve, 4000));
    expect(captures(), "a capture 409 is never retried").toBe(sent);
  } finally { await fixture.close(); }
}, 240_000);
