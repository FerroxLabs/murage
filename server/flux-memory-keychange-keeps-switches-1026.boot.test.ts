// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LEDGER-1026 H06 follow-up (r19 NEXT 5; q1026-fluxkeep). Owners: flux.memory switches + this witness = q1026-l3memcore / q1026-fluxkeep;
// the Flux key save (flux-connection-apply.ts) = its transaction; rulings = MAIN. A BOOTED server with a Flux bot: the owner changes the
// Flux key through POST /api/flux-connection/mutate (replace; disconnect then connect; replace and back to the old key), then saves
// "Use Flux memory" through POST /api/memory/flux-memory (the only Flux memory setting an owner can save), then the server restarts on
// the same profile. The key save must not drop the saved flux.memory section, or the switch save writes { external } alone and an
// operator's saved kill switch (flux.memory.enabled=false) is gone from config.json: owner turns then reach Flux memory.
// An owner turn runs after the key change, after the switch save and after the restart; the child's fetch records every Flux request,
// so "nothing sent to Flux memory at any point" is every recorded request of the whole row.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const oldKey = "sk-flux-keychange-fixture-old-000000", newKey = "sk-flux-keychange-fixture-new-000000";
type Step = { action: "replace" | "connect"; key: string } | { action: "disconnect" };
const KEY_CHANGES: Record<string, { steps: Step[]; finalKey: string }> = {
  "key replaced": { steps: [{ action: "replace", key: newKey }], finalKey: newKey },
  "key removed then added": { steps: [{ action: "disconnect" }, { action: "connect", key: newKey }], finalKey: newKey },
  "key replaced then the old key restored": { steps: [{ action: "replace", key: newKey }, { action: "replace", key: oldKey }], finalKey: oldKey },
};
type Row = { label: string; memory: Record<string, unknown>; change: keyof typeof KEY_CHANGES; save: boolean; want: { external: boolean; enabled: boolean | undefined; memory: "off" | "on" } };
const ROWS: Row[] = [
  ...Object.keys(KEY_CHANGES).map(change => ({ label: `Use Flux memory saved Off, ${change}, Off saved again`, memory: { external: false }, change, save: false, want: { external: false, enabled: undefined, memory: "off" as const } })),
  ...Object.keys(KEY_CHANGES).map(change => ({ label: `kill switch enabled=false, ${change}, Use Flux memory saved On`, memory: { enabled: false }, change, save: true, want: { external: true, enabled: false, memory: "off" as const } })),
  // control: the recorder sees Flux memory when it is really on (no kill switch, switch saved On)
  { label: "control: no kill switch, key replaced, Use Flux memory saved On", memory: {}, change: "key replaced", save: true, want: { external: true, enabled: undefined, memory: "on" } },
];

it.each(ROWS.map(row => [row.label, row] as const))("%s: after restart still the same, Flux memory sent only when on", async (_label, row) => {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const dir = process.env.MURAGE_DATA_DIR, file = path.join(dir, 'config.json'), seeded = path.join(dir, 'flux-keychange-seeded');
    if (!fs.existsSync(seeded)) {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      cfg.flux = { apiKey: ${JSON.stringify(oldKey)}, memory: ${JSON.stringify(row.memory)} };
      cfg.instances = { ...cfg.instances, fluxchat: { driver: 'openai-compat', displayName: 'Flux chat fixture', config: { url: 'https://api.fluxrouter.ai/v1', key: ${JSON.stringify(oldKey)}, model: 'flux-fast' } } };
      fs.writeFileSync(file, JSON.stringify(cfg));
      fs.writeFileSync(seeded, '1');
    }
    const wire = path.join(dir, 'flux-wire.jsonl');
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const req = typeof input === 'string' || input instanceof URL ? null : input;
      const url = new URL(req ? req.url : String(input));
      if (url.hostname === 'api.fluxrouter.ai' || url.hostname === 'fluxrouter.ai') {
        if (url.pathname === '/v1/memory/status') return Response.json({ status: 'on', account: 'a'.repeat(16) });
        if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: 'flux-fast', object: 'model', owned_by: 'fixture' }] });
        if (url.pathname === '/v1/chat/completions') {
          const h = new Headers(req ? req.headers : init?.headers);
          fs.appendFileSync(wire, JSON.stringify({ kind: 'chat', inject: h.get('x-flux-memory-inject'), feature: h.get('x-flux-feature') }) + '\\n');
          const sse = 'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'Noted, your sister is Ana.' } }] }) + '\\n\\n' +
            'data: ' + JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }) + '\\n\\n' + 'data: [DONE]\\n\\n';
          return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }
        // Flux memory is every /v1/memory/ request (capture, spaces, forget); key health, spend and the rest are recorded as other
        const memory = url.pathname.startsWith('/v1/memory/');
        fs.appendFileSync(wire, JSON.stringify({ kind: memory ? 'memory' : 'other', path: url.pathname }) + '\\n');
        return memory ? Response.json({ status: 'ok', receipts: [] }) : Response.json({ error: 'fixture endpoint unavailable' }, { status: 404 });
      }
      if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return original(input, init);
      throw new Error('external fetch refused by the isolated Flux key-change fixture');
    };
  ` });
  try {
    const owner = async () => {
      const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
      const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
      return async (method: string, path: string, body?: unknown) => {
        const response = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
        return { status: response.status, body: await response.json() as any };
      };
    };
    let api = await owner();
    const listed = await api("GET", "/api/provider-connections");
    const connection = listed.body.connections.find((entry: any) => entry.preset === "flux");
    expect(connection, "flux connection").toBeTruthy();
    expect((await api("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
    const made = await api("POST", "/api/bots", { name: "Flux key change fixture", modelSelection: { instanceId: "fluxchat", connectionId: connection.id, model: "flux-fast" } });
    expect(made.status).toBe(201);
    const bot = made.body.bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const wireFile = join(fixture.info.dataDir, "flux-wire.jsonl");
    const wire = () => existsSync(wireFile) ? readFileSync(wireFile, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { kind: string; inject?: string | null; feature?: string | null; path?: string }) : [];
    const turn = async (text: string) => {
      // an owner turn's chat says x-flux-feature: chat; Murage's own calls (memory extraction: feature memory) must not stand in for it,
      // or the next step (a restart) can end the turn before it reaches Flux
      const ownerChats = () => wire().filter(entry => entry.kind === "chat" && entry.feature === "chat").length;
      const chats = ownerChats();
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId })).status, text).toBeLessThan(300);
      await expect.poll(ownerChats, { timeout: 60_000, message: text }).toBeGreaterThan(chats);
    };
    const settle = async () => {
      // the capture worker posts after the turn finishes: the control row shows it arrives well inside this wait
      if (row.want.memory === "on") await expect.poll(() => wire().filter(entry => entry.kind === "memory").length, { timeout: 30_000 }).toBeGreaterThan(0);
      else await new Promise(resolve => setTimeout(resolve, 8000));
    };
    const saved = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).flux;

    for (const step of KEY_CHANGES[row.change].steps) {
      const status = await api("GET", "/api/flux-connection");
      expect(status.status).toBe(200);
      const changed = await api("POST", "/api/flux-connection/mutate", { revision: status.body.revision, ...step });
      expect(changed.status, `${step.action}: ${JSON.stringify(changed.body)}`).toBe(200);
    }
    expect(saved().apiKey, "the key change is saved").toBe(KEY_CHANGES[row.change].finalKey);
    await turn("my sister is called Ana");
    expect((await api("POST", "/api/memory/flux-memory", { external: row.save })).status).toBe(200);
    await turn("my brother is called Ben");
    await settle();
    const before = (await api("GET", "/api/memory/flux-memory")).body;
    const beforeDisk = saved();

    await fixture.restart();
    api = await owner();
    await turn("my cousin is called Cai");
    await settle();
    const after = (await api("GET", "/api/memory/flux-memory")).body;
    const afterDisk = saved();

    const off = { capture: "off", inject: "off" }, on = { capture: "on", inject: "on" };
    const ownerTurn = row.want.memory === "on" ? on : off;
    const chats = wire().filter(entry => entry.kind === "chat");
    expect({
      beforeRestart: { switch: before.external, ownerTurn: before.ownerTurn, killSwitchOnDisk: beforeDisk.memory?.enabled, keyOnDisk: beforeDisk.apiKey === KEY_CHANGES[row.change].finalKey },
      afterRestart: { switch: after.external, ownerTurn: after.ownerTurn, killSwitchOnDisk: afterDisk.memory?.enabled, keyOnDisk: afterDisk.apiKey === KEY_CHANGES[row.change].finalKey },
      everyTurnReachedFlux: chats.filter(entry => entry.feature === "chat").length >= 3,
      // a chat without x-flux-memory-inject: off takes Flux memory; the control row shows the recorder sees it
      chatTookFluxMemory: chats.some(entry => (entry.inject ?? "on") === "on"),
      sentToFluxMemory: wire().some(entry => entry.kind === "memory"),
    }, `after key change, switch save and restart (other Flux requests: ${wire().filter(entry => entry.kind === "other").map(entry => entry.path).join(" ")})`).toEqual({
      beforeRestart: { switch: row.want.external, ownerTurn, killSwitchOnDisk: row.want.enabled, keyOnDisk: true },
      afterRestart: { switch: row.want.external, ownerTurn, killSwitchOnDisk: row.want.enabled, keyOnDisk: true },
      everyTurnReachedFlux: true,
      chatTookFluxMemory: false,
      sentToFluxMemory: row.want.memory === "on",
    });
  } finally { await fixture.close(); }
}, 300_000);
