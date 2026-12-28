// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Deletes still owed to Flux Memory when the owner changes the Flux key. A BOOTED server: an owner turn on a Flux bot is captured, the
// owner deletes the bot, and at once disconnects Flux or replaces its key through the production routes. A stand-in Flux in the
// server's own fetch records every memory request with the key it carried (no request leaves the process).
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const OLD = "sk-flux-owed-change-fixture-old000", NEXT = "sk-flux-owed-change-fixture-new000";
const COMMIT = "b".repeat(64);
type Wire = { method: string; path: string; key: string; at: number };

/** The owed deletes become due now, as after the backoff. */
function makeDue(file: string) {
  const db = new DatabaseSync(file);
  try { db.exec("PRAGMA busy_timeout=5000"); expect(Number(db.prepare("UPDATE flux_mem_owed SET next_at=0").run().changes)).toBeGreaterThan(0); } finally { db.close(); }
}

async function boot() {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const dir = process.env.MURAGE_DATA_DIR, file = path.join(dir, 'config.json');
    process.env.MURAGE_MODEL_PROVIDER_COMMIT_TOKEN = '${COMMIT}';
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.flux = { apiKey: '${OLD}', memory: { spaces: true, external: true } };
    cfg.instances = { ...cfg.instances, fluxchat: { driver: 'openai-compat', displayName: 'Flux chat fixture', config: { url: 'https://api.fluxrouter.ai/v1', key: '${OLD}', model: 'flux-fast' } } };
    fs.writeFileSync(file, JSON.stringify(cfg));
    const wire = path.join(dir, 'flux-wire.jsonl'), away = path.join(dir, 'flux-away'), late = path.join(dir, 'flux-late');
    const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const req = typeof input === 'string' || input instanceof URL ? null : input;
      const url = new URL(req ? req.url : String(input));
      if (url.hostname === 'api.fluxrouter.ai' || url.hostname === 'fluxrouter.ai') {
        if (url.pathname === '/v1/chat/completions') {
          const sse = 'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Noted.' } }] }) + '\\n\\n' +
            'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }) + '\\n\\n' + 'data: [DONE]\\n\\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.pathname.startsWith('/v1/memory/')) {
          const method = String(init?.method ?? 'GET'), key = String(new Headers(init?.headers).get('authorization') ?? '').replace('Bearer ', '');
          fs.appendFileSync(wire, JSON.stringify({ method, path: url.pathname, key, at: Date.now() }) + '\\n');
          // Flux is away: the connection stays open and nothing answers, until the caller gives up
          if (fs.existsSync(away)) return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))));
          // Flux is slow: a capture the caller gave up on still lands there a little later; until then the bot's space does not exist
          if (fs.existsSync(late)) {
            if (url.pathname.endsWith('/events')) return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => { setTimeout(() => { fs.writeFileSync(late, 'landed'); }, 1200); reject(new Error('aborted')); }));
            if (method === 'DELETE') {
              if (fs.readFileSync(late, 'utf8') !== 'landed') return answer(404, { error: { code: 'memory_not_found' } });
              fs.writeFileSync(late, 'deleted');
            }
          }
          if (url.pathname.endsWith('/events')) return answer(202, { source_id: 'fixture-source' });
          if (url.pathname.includes('/operations/')) return answer(200, { operation_id: 'op_1', status: 'done' });
          return answer(202, { operation_id: 'op_1' });
        }
        if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'flux-fast', object: 'model', owned_by: 'fixture' }] });
        return answer(404, { error: 'fixture endpoint unavailable' });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated fixture');
    };
  ` });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(fixture.info.url + path, {
      method, headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret, authorization: `Bearer ${COMMIT}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const wireFile = join(fixture.info.dataDir, "flux-wire.jsonl");
  const wire = (): Wire[] => existsSync(wireFile) ? readFileSync(wireFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Wire) : [];
  const deletes = () => wire().filter(call => call.method === "DELETE");
  /** One captured turn, then the owner deletes the bot: its Flux space is owed a delete, not yet due. */
  const captureThenDeleteBot = async () => {
    const connection = (await api("GET", "/api/provider-connections")).body.connections.find((row: any) => row.preset === "flux");
    expect((await api("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
    const bot = (await api("POST", "/api/bots", { name: "Owed fixture", modelSelection: { instanceId: "fluxchat", connectionId: connection.id, model: "flux-fast" } })).body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "my sister is called Ana", threadId: bot.threadId })).status).toBeLessThan(300);
    await expect.poll(() => wire().filter(call => call.path.endsWith("/events")).length, { timeout: 60_000 }).toBe(1);
    const removed = await api("DELETE", `/api/bots/${bot.id}`);
    expect(removed.status, JSON.stringify(removed.body)).toBeLessThan(300);
    expect(deletes()).toEqual([]);
  };
  return { fixture, api, wire, deletes, captureThenDeleteBot, awayFile: join(fixture.info.dataDir, "flux-away"), lateFile: join(fixture.info.dataDir, "flux-late") };
}

it("disconnect: the owed delete is sent with the key before the key goes, and nothing stays open", async () => {
  const { fixture, api, wire, deletes, captureThenDeleteBot } = await boot();
  try {
    await captureThenDeleteBot();
    const before = (await api("GET", "/api/flux-connection")).body;
    const gone = await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: before.revision });
    expect(gone.status).toBe(200);
    expect(gone.body.configured).toBe(false);
    expect(deletes().map(call => call.key), "the bot's space DELETE, before the key was removed").toEqual([OLD]);
    expect(gone.body.deletesWaiting).toBeUndefined();
    const sent = wire().length;
    await new Promise(resolve => setTimeout(resolve, 2000));
    expect(wire().length, "nothing is sent once the key is gone").toBe(sent);
  } finally { await fixture.close(); }
}, 240_000);

it("replace, the desktop's reserved write: the owed delete is sent with the old key, never with the new one", async () => {
  const { fixture, api, wire, deletes, captureThenDeleteBot } = await boot();
  try {
    await captureThenDeleteBot();
    const before = (await api("GET", "/api/flux-connection")).body;
    const reserved = await api("POST", "/api/flux-connection/replace", { phase: "begin", input: { action: "replace", revision: before.revision, key: NEXT } });
    expect(reserved.status).toBe(200);
    expect(deletes().map(call => call.key), "sent before the desktop writes the new key").toEqual([OLD]);
    const committed = await api("POST", "/api/flux-connection/replace", { phase: "commit", lease: reserved.body.lease });
    expect(committed.status).toBe(200);
    expect(committed.body.deletesWaiting).toBeUndefined();
    expect((await api("POST", "/api/flux-connection/replace", { phase: "finish", lease: reserved.body.lease })).status).toBe(200);
    expect(wire().filter(call => call.key === NEXT)).toEqual([]);
  } finally { await fixture.close(); }
}, 240_000);

it("Flux is away: the disconnect still finishes in seconds, the key is gone, and the owner is told what stayed open", async () => {
  const { fixture, api, wire, deletes, captureThenDeleteBot, awayFile } = await boot();
  try {
    await captureThenDeleteBot();
    writeFileSync(awayFile, "");
    const before = (await api("GET", "/api/flux-connection")).body, started = Date.now();
    const gone = await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: before.revision });
    expect(gone.status).toBe(200);
    expect(gone.body.configured).toBe(false);
    expect(Date.now() - started, "a short limit, never the request's own 30 s").toBeLessThan(12_000);
    expect(deletes().map(call => call.key)).toEqual([OLD]);
    expect(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8").includes(`"flux":{"apiKey":"${OLD}"`)).toBe(false);
    expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).flux.apiKey).toBe("");
    // the deleted bot; its conversation goes with its space
    expect(gone.body.deletesWaiting).toBe(1);
    expect((await api("GET", "/api/flux-connection")).body.deletesWaiting, "still said when the owner comes back").toBe(1);
    const sent = wire().length;
    await new Promise(resolve => setTimeout(resolve, 2000));
    expect(wire().length, "the removed key is not used again").toBe(sent);
  } finally { await fixture.close(); }
}, 240_000);

it("a delete that overtakes the bot's first capture: the disconnect asks again until the capture has landed at Flux and is deleted there", async () => {
  const { fixture, api, deletes, captureThenDeleteBot, lateFile } = await boot();
  try {
    writeFileSync(lateFile, "");
    await captureThenDeleteBot();
    const before = (await api("GET", "/api/flux-connection")).body;
    const gone = await api("POST", "/api/flux-connection/mutate", { action: "disconnect", revision: before.revision });
    expect(gone.status).toBe(200);
    await expect.poll(() => readFileSync(lateFile, "utf8"), { timeout: 5_000 }).not.toBe("");
    expect(readFileSync(lateFile, "utf8"), "the capture that landed late is deleted at Flux").toBe("deleted");
    expect(new Set(deletes().map(call => call.key))).toEqual(new Set([OLD]));
    expect(gone.body.deletesWaiting).toBeUndefined();
  } finally { await fixture.close(); }
}, 240_000);

it("the desktop is still writing the new key: nothing more is sent with the old one, and after a failed write the worker goes on", async () => {
  const { fixture, api, wire, deletes, captureThenDeleteBot, awayFile } = await boot();
  try {
    await captureThenDeleteBot();
    writeFileSync(awayFile, "");
    const before = (await api("GET", "/api/flux-connection")).body;
    const reserved = await api("POST", "/api/flux-connection/replace", { phase: "begin", input: { action: "replace", revision: before.revision, key: NEXT } });
    expect(reserved.status).toBe(200);
    unlinkSync(awayFile);
    // a delete that is due while the desktop writes: the row is moved to now, and a deletion wakes the worker
    await new Promise(resolve => setTimeout(resolve, 5500)); // the capture's own grace is over
    const sent = wire().length;
    makeDue(join(fixture.info.dataDir, "messages.db"));
    const extra = await api("POST", "/api/bots", { name: "Second fixture" });
    expect((await api("DELETE", `/api/bots/${extra.body.bot.id}`)).status).toBeLessThan(300);
    await new Promise(resolve => setTimeout(resolve, 4000));
    expect(wire().length, "no request with the old key before the commit").toBe(sent);
    expect((await api("POST", "/api/flux-connection/replace", { phase: "rollback", lease: reserved.body.lease })).status).toBe(200);
    expect((await api("POST", "/api/flux-connection/replace", { phase: "finish", lease: reserved.body.lease })).status).toBe(200);
    await expect.poll(() => deletes().length, { timeout: 20_000 }).toBeGreaterThan(1);
    expect(new Set(wire().map(call => call.key))).toEqual(new Set([OLD]));
  } finally { await fixture.close(); }
}, 240_000);
