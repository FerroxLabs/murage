// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Capture-side Flux 409 (MAIN-RULING board :12391 (1) and :12481, Astra :12459). Owners: Murage side = q1025-fluxread; Flux side =
// FluxMain. A BOOTED server per code: an owner turn on a Flux bot goes through POST /api/bots/:id/messages, the real capture worker
// POSTs the turn to Flux Memory, the child's fetch answers it with a recorded Flux 409 body, and the owner reads the result at
// GET /api/memory/flux-memory (the route Settings reads). The owner line must name the Flux code in plain words (code first).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

const REPLY = "Noted, your sister is Ana.";
// C-INCOMPLETE: a labelled credential latches the turn, so its recorder reads (and the seam below throws: the list is not whole). The value sits in its own constant so the public secret scan does not read a fixture as a key.
const LATCH_VALUE = "Fx7Qp2Lm9Rt4Vb8N3Kd", SECRET_REPLY = `Noted, your sister is Ana. password: ${LATCH_VALUE}`;
const HELD = "Murage held back this message because it may repeat something that must stay hidden.";
// code = null: Flux Memory accepts the capture (202). Each capture request is recorded with its body (no request leaves the process).
// incomplete: the turn's masked-value list is truly not whole (the recorder's own scan throws on the reply), design C-INCOMPLETE (:140)
// empty: the provider answers with no text, so the openai-compat driver ends the turn with the non-null stopReason "empty_response"
// leaseFree: the turn's only end is a turn.completed no dispatch lease proves (a foreign turn id), design R4/R6 (W-LEASEFREE-FLUX)
async function boot(code: string | null, incomplete = false, empty = false, leaseFree = false) {
  const foreignEnd = leaseFree ? `
    const { OpenAICompatDriver } = await import(${JSON.stringify(new URL("./drivers/openai-compat.ts", import.meta.url).href)});
    const create = OpenAICompatDriver.create;
    OpenAICompatDriver.create = async function (input) {
      const instance = await create.call(this, input);
      if (input.instanceId === 'fluxchat') { const adapter = instance.adapter, onEvent = adapter.onEvent.bind(adapter);
        adapter.onEvent = listener => onEvent((event, source) => listener(event.type === 'turn.completed' && event.turnId ? { ...event, turnId: event.turnId + '-foreign' } : event, source)); }
      return instance;
    };` : "";
  const seam = foreignEnd + (incomplete ? `
    const collector = await import(${JSON.stringify(new URL("./harness/audience-collector.ts", import.meta.url).href)});
    const { scanTurnText } = await import(${JSON.stringify(new URL("./redact.ts", import.meta.url).href)});
    collector.setMaskedValueScannerForTest((text, options) => { if (text.includes('Fx7Qp2Lm9Rt4Vb8N3Kd')) throw new Error('fixture scanner'); return scanTurnText(text, options); });` : "");
  return launchVerificationServer(process.env, undefined, { ...(incomplete ? { env: { NODE_ENV: "test" } } : {}), instrumentationSource: seam + `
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
        if (url.pathname === '/v1/memory/status') return Response.json({ status: 'on', account: 'a'.repeat(16) });
        if (url.pathname === '/v1/chat/completions') {
          const sse = (${JSON.stringify(empty)} ? '' : 'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: ${JSON.stringify(incomplete ? SECRET_REPLY : REPLY)} } }] }) + '\\n\\n') +
            'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }) + '\\n\\n' + 'data: [DONE]\\n\\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.pathname.startsWith('/v1/memory/')) {
          fs.appendFileSync(wire, JSON.stringify({ kind: 'capture', body: String(init?.body ?? '') }) + '\\n');
          if (${JSON.stringify(code)} === null) return new Response(JSON.stringify({ source_id: 'fixture-source' }), { status: 202, headers: { 'content-type': 'application/json' } });
          return new Response(JSON.stringify({ error: { message: 'refused', type: 'invalid_request_error', param: null, code: ${JSON.stringify(code)} } }), { status: 409, headers: { 'content-type': 'application/json' } });
        }
        if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'flux-fast', object: 'model', owned_by: 'fixture' }] });
        return Response.json({ error: 'fixture endpoint unavailable' }, { status: 404 });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated capture-409 fixture');
    };
  ` });
}

// The text of each recorded capture body (flux-memory-capture.ts: the owner's own words, never the reply).
const captured = (wireFile: string) => existsSync(wireFile) ? readFileSync(wireFile, "utf8").split("\n").filter(Boolean)
  .map(line => String((JSON.parse(JSON.parse(line).body || "{}") as { text?: string }).text ?? "")) : [];

it.each(CASES)("W20: a capture 409 %s reaches the owner as a plain line naming the Flux code, and capture is not retried", async (code, words) => {
  const fixture = await boot(code);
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
    // the whole capture body text: the owner's words and nothing of the reply
    expect(captured(wireFile)[0], "text of the capture body").toBe("User: my sister is called Ana");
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
    if (!field) {
      const checked = (await api("GET", "/api/memory/flux-memory?check=1")).body;
      const resumed = code === "memory_account_not_enabled" || code === "memory_consent_disabled";
      expect({ account: checked.account, blocked: Boolean(checked.keyOff), captures: captures() })
        .toEqual({ account: "on", blocked: !resumed, captures: sent });
    }
  } finally { await fixture.close(); }
}, 240_000);

// q1026-ownerverb S13 (MAIN-RULING :35815 (4)(c)): the openai-compat driver ends an ordinary successful turn with stopReason null
// (drivers/openai-chat.ts:1707, contracts.ts:154). A turn with nothing to mask stores its strict row as the reply, byte for byte, and
// Flux Memory receives the owner's words of it; the held-back line in the stored row or a missing capture fails here.
async function ownerTurn(incomplete: boolean, leaseFree = false) {
  const fixture = await boot(null, incomplete, false, leaseFree);
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    const connection = (await api("GET", "/api/provider-connections")).body.connections.find((row: any) => row.preset === "flux");
    expect((await api("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
    const bot = (await api("POST", "/api/bots", { name: "Null stop fixture", modelSelection: { instanceId: "fluxchat", connectionId: connection.id, model: "flux-fast" } })).body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "my sister is called Ana", threadId: bot.threadId })).status).toBeLessThan(300);
    const stored = () => {
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
      try {
        return db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot' ORDER BY rowid").all(bot.threadId)
          .map(row => JSON.parse(String(row.json))).filter((row: { kind: string; murageLine?: true }) => row.kind === "text" && !row.murageLine)
          .map((row: { text: string; ownerMasked?: true }) => ({ text: row.text, ownerMasked: row.ownerMasked }));
      } finally { db.close(); }
    };
    // the turn has ended: the owner's own read shows the finished reply (its labelled credential, if any, masked as on 1.0.25)
    const ownerRead = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages
      .filter((row: { role: string; kind: string }) => row.role === "bot" && row.kind === "text").map((row: { text: string }) => row.text) as string[];
    if (leaseFree) await expect.poll(() => stored().length, { timeout: 60_000 }).toBe(1);
    else if (!incomplete) await expect.poll(ownerRead, { timeout: 60_000 }).toContain(REPLY);
    else await expect.poll(async () => (await ownerRead()).some(text => text.startsWith(REPLY)), { timeout: 60_000 }).toBe(true);
    const wireFile = join(fixture.info.dataDir, "flux-wire.jsonl");
    if (!incomplete && !leaseFree) {
      // the stored (strict) row is released at the turn's end, not left as the held-back line
      await expect.poll(stored, { timeout: 15_000 }).toEqual([{ text: REPLY, ownerMasked: undefined }]);
      await expect.poll(() => captured(wireFile), { timeout: 30_000 }).toEqual(["User: my sister is called Ana"]);
    } else {
      // a list that is not whole, or an end no lease proves (R6), never releases: the stored row stays the held-back line and no capture
      // leaves the computer (W-NULLSTOP-ROW is the pair's proven end: the same reply released and captured)
      await new Promise(resolve => setTimeout(resolve, 5000));
      expect(captured(wireFile), "no capture of an unproven turn").toEqual([]);
      expect(stored()).toEqual([{ text: HELD, ownerMasked: true }]);
    }
  } finally { await fixture.close(); }
}

it("W-NULLSTOP-ROW an ordinary openai-compat owner turn stores its reply byte for byte and sends the owner's words to Flux Memory", () => ownerTurn(false), 240_000);
// q1026-ownerverb F1 R4/R6 + S13 (Astra 650c45233c NOTE): the lease-free pair's capture side; the reply ends only by a turn.completed under a
// foreign turn id, which no dispatch lease proves (index.ts:14111, :15561), so its words reach neither the stored row nor Flux Memory
it("W-LEASEFREE-FLUX an owner turn whose only end no lease proves keeps its stored row held and sends no capture", () => ownerTurn(false, true), 240_000);
it("C-INCOMPLETE an openai-compat owner turn whose list is not whole keeps its stored row held and sends no capture; the owner reads the reply", () => ownerTurn(true), 240_000);

// q1026-ownerverb MAIN-RULING :35815 (4)(e): an ordinary openai-compat turn ends with stopReason null (drivers/openai-chat.ts:1707); the
// audience collector's text() check throws on that null and its catch sends the audience a «redacted» marker and a bare end
// (audience-collector.ts:281, :445). What the owner's own live stream shows for such a turn:
async function liveTurn(empty: boolean, check: (frames: string[]) => void) {
  const fixture = await boot(null, false, empty);
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    const connection = (await api("GET", "/api/provider-connections")).body.connections.find((row: any) => row.preset === "flux");
    expect((await api("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
    const bot = (await api("POST", "/api/bots", { name: "Null stop live fixture", modelSelection: { instanceId: "fluxchat", connectionId: connection.id, model: "flux-fast" } })).body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const abort = new AbortController();
    const stream = await fetch(fixture.info.url + "/api/events", { headers: { ...headers, accept: "text/event-stream" }, signal: abort.signal });
    expect(stream.status).toBe(200);
    let live = "";
    const reading = (async () => { const decoder = new TextDecoder(); try { for await (const chunk of stream.body as any) live += decoder.decode(chunk, { stream: true }); } catch { /* aborted */ } })();
    try {
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "my sister is called Ana", threadId: bot.threadId })).status).toBeLessThan(300);
      const frames = () => live.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).filter(line => line.includes(bot.threadId));
      await expect.poll(() => frames().some(frame => frame.includes("turn.completed") || frame.includes("turn.ended")), { timeout: 60_000 }).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 2000));
      check(frames());
    } finally { abort.abort(); await reading; }
  } finally { await fixture.close(); }
}

it("W-NULLSTOP-LIVE the owner's live stream of an ordinary openai-compat turn carries the reply and no «redacted» marker", () => liveTurn(false, frames => {
  expect(frames.some(frame => frame.includes(REPLY)), "the owner's live stream carries the reply").toBe(true);
  expect(frames.filter(frame => frame.includes("«redacted»")), "no «redacted» marker on the owner's live stream").toEqual([]);
}), 240_000);

// q1026-ownerverb P3 null mutants of nullableText (audience-collector.ts:192): null is read as absent, but a real value of the same
// contract-nullable field still reaches the owner. A turn that ends with stopReason "empty_response" shows it on the owner's live end
// frame, and the session.started frame names the model; a reader that skips or loses the field fails here.
it("W-NULLABLE-KEEP a non-null stopReason and the session model still reach the owner's live stream", () => liveTurn(true, frames => {
  const ends = frames.map(frame => JSON.parse(frame)).map(event => event.event ?? event).filter(event => event.type === "turn.completed");
  expect(ends.map(event => event.stopReason), "the end frame carries the non-null stopReason").toContain("empty_response");
  const started = frames.map(frame => JSON.parse(frame)).map(event => event.event ?? event).filter(event => event.type === "session.started");
  expect(started.map(event => event.model), "the session.started frame names the model").toContain("flux-fast");
}), 240_000);
