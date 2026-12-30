// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LEDGER-1026 H06 (Sean 12-01: Flux memory stays off until 1.0.26; Sean decides when it goes on). Owners: the default = q1026-l3memcore;
// turning it on = Sean via MAIN. A BOOTED server with a Flux key: an owner turn on a Flux bot goes through POST /api/bots/:id/messages,
// the child's fetch records every Flux request, and Settings reads GET /api/memory/flux-memory. With no saved "Use Flux memory"
// choice (a fresh profile, or one upgraded from 1.0.25 whose config has a flux.memory section but no external key) the owner turn
// sends Flux nothing to keep and takes nothing from it. Only an owner's own saved switch turns it on (the control row).
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const key = "sk-flux-default-off-fixture-000000";
const ROWS: Array<[string, "off" | "on", Record<string, unknown> | undefined]> = [
  ["fresh profile (no flux.memory section)", "off", undefined],
  ["upgraded profile (1.0.25 flux.memory section, no saved switch)", "off", { enabled: true, inject: true, spaces: true }],
  ["the owner saved Use Flux memory on", "on", { spaces: true, external: true }],
];

it.each(ROWS)("H06: %s: owner turn Flux memory is %s", async (_label, want, memory) => {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const dir = process.env.MURAGE_DATA_DIR, file = path.join(dir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.flux = { apiKey: ${JSON.stringify(key)}, ...(${JSON.stringify(memory ?? null)} ? { memory: ${JSON.stringify(memory ?? null)} } : {}) };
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
          const h = new Headers(req ? req.headers : init?.headers);
          fs.appendFileSync(wire, JSON.stringify({ kind: 'chat', inject: h.get('x-flux-memory-inject') }) + '\\n');
          const sse = 'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Noted, your sister is Ana.' } }] }) + '\\n\\n' +
            'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }) + '\\n\\n' + 'data: [DONE]\\n\\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        if (url.pathname.startsWith('/v1/memory/')) {
          fs.appendFileSync(wire, JSON.stringify({ kind: 'capture' }) + '\\n');
          return Response.json({ status: 'ok', receipts: [] });
        }
        if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'flux-fast', object: 'model', owned_by: 'fixture' }] });
        return Response.json({ error: 'fixture endpoint unavailable' }, { status: 404 });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated Flux default-off fixture');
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
    const made = await api("POST", "/api/bots", { name: "Flux default fixture", modelSelection: { instanceId: "fluxchat", connectionId: connection.id, model: "flux-fast" } });
    expect(made.status).toBe(201);
    const bot = made.body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const wireFile = join(fixture.info.dataDir, "flux-wire.jsonl");
    const wire = () => existsSync(wireFile) ? readFileSync(wireFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { kind: string; inject?: string | null }) : [];
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "my sister is called Ana", threadId: bot.threadId })).status).toBeLessThan(300);
    await expect.poll(() => wire().some(row => row.kind === "chat"), { timeout: 60_000 }).toBe(true);
    // the capture worker posts after the turn finishes: the control row shows it arrives well inside this wait
    if (want === "on") await expect.poll(() => wire().filter(row => row.kind === "capture").length, { timeout: 30_000 }).toBeGreaterThan(0);
    else await new Promise(resolve => setTimeout(resolve, 8000));
    const state = (await api("GET", "/api/memory/flux-memory")).body;
    const chat = wire().find(row => row.kind === "chat")!;
    const captures = wire().filter(row => row.kind === "capture").length;
    expect({ settingsSwitch: state.external, ownerTurn: state.ownerTurn, chatInject: chat.inject ?? "on", captured: captures > 0 }, "owner turn Flux memory")
      .toEqual(want === "on"
        ? { settingsSwitch: true, ownerTurn: { capture: "on", inject: "on" }, chatInject: "off", captured: true }
        : { settingsSwitch: false, ownerTurn: { capture: "off", inject: "off" }, chatInject: "off", captured: false });
  } finally { await fixture.close(); }
}, 240_000);
