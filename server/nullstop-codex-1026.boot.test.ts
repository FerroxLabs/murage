// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-ownerverb S13 class sweep (MAIN-RULING board :35815 (4)(b), SITES.md B), one row per driver that ends every ordinary
// successful turn with stopReason null (contracts.ts:154): Codex (drivers/codex.ts:2702 settle(true, null) -> :1830 extra.stopReason
// null) and ACP (drivers/acp/core.ts:6014 settleClean -> settle(true, null, "turn_complete") -> :4832). Through the booted server and
// the repository fake engine (POST /api/bots/:id/messages), an owner turn with nothing to mask stores its strict row as the reply byte
// for byte; the held-back line in the stored row fails here.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const DRIVERS: Array<[string, string, string, string, string]> = [
  // [row, driver, fake engine, model, the fake's ordinary reply]
  ["Codex", "codex", "fake-codex-app-server.ts", "gpt-fake-default", "done from fake codex"],
  ["ACP", "grokAgent", "fake-acp-cli.ts", "fake-model", "hello from fake acp"],
];

async function bootEngine(driver: string, fake: string, environment: Record<string, string> = {}, extra = "") {
  const root = resolve(".");
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import { readFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    process.env.NODE_ENV = 'test';
    globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;
    process.env.MURAGE_ENGINE_EXCLUSION_PATH = ${JSON.stringify(join(root, "server/testing/engine-exclusion-stub.cjs"))};
    const file = join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    cfg.instances = { enginefake: { driver: ${JSON.stringify(driver)}, environment: ${JSON.stringify(environment)}, config: { cli: ${JSON.stringify(join(root, "server/testing", fake))}, fullAuto: true } } };
    ${extra} writeFileSync(file, JSON.stringify(cfg));
  ` });
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    const headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    return { fixture, headers, api };
  } catch (error) { await fixture.close(); throw error; }
}

describe.skipIf(process.platform === "win32")("W-NULLSTOP-DRIVERS", () => {
  it.each(DRIVERS)("an ordinary %s owner turn stores its reply byte for byte, not the held-back line", async (_row, driver, fake, model, REPLY) => {
    const { fixture, api } = await bootEngine(driver, fake);
    try {
      const made = await api("POST", "/api/bots", { name: "Null stop fixture", modelSelection: { instanceId: "enginefake", model } });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const bot = made.body.bot as { id: string; threadId: string };
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "say done", threadId: bot.threadId })).status).toBeLessThan(300);
      // the turn has ended: the owner's own read shows the finished reply
      const ownerRead = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages
        .filter((row: { role: string; kind: string }) => row.role === "bot" && row.kind === "text").map((row: { text: string }) => row.text) as string[];
      await expect.poll(ownerRead, { timeout: 60_000 }).toContain(REPLY);
      await expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === bot.id)?.busy, { timeout: 30_000 }).toBeFalsy();
      const stored = () => {
        const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
        try {
          return db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot' ORDER BY rowid").all(bot.threadId)
            .map(row => JSON.parse(String(row.json))).filter((row: { kind: string; murageLine?: true }) => row.kind === "text" && !row.murageLine)
            .map((row: { text: string; ownerMasked?: true }) => ({ text: row.text, ownerMasked: row.ownerMasked }));
        } finally { db.close(); }
      };
      // the stored (strict) row is released at the turn's end, not left as the held-back line
      await expect.poll(stored, { timeout: 15_000 }).toEqual([{ text: REPLY, ownerMasked: undefined }]);
    } finally { await fixture.close(); }
  }, 240_000);
  // W-NULLMODEL-PIN (NEXT r36 item 3, audience-collector.ts:261): the one booted path where a bot with a model set gets session.started
  // model null is a refused ACP model pin (acp/core.ts:8288 pinConfirmed false -> model null, emitted from the catch at :8436). The owner's
  // live stream then carries the real failure line and stop reason; reading that null as a bad text field held the whole turn back, so
  // the owner saw «redacted» in place of the error and lost the session.started frame.
  it("W-NULLMODEL-PIN a refused ACP model pin (session.started model null) shows the owner the real error, not «redacted»", async () => {
    const { fixture, headers, api } = await bootEngine("grokAgent", "fake-acp-cli.ts", { FAKE_ACP_MODE: "set-model-invalid-params" });
    try {
      const made = await api("POST", "/api/bots", { name: "Null model fixture", modelSelection: { instanceId: "enginefake", model: "fake-model" } });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const bot = made.body.bot as { id: string; threadId: string };
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
      const abort = new AbortController();
      const stream = await fetch(fixture.info.url + "/api/events", { headers: { ...headers, accept: "text/event-stream" }, signal: abort.signal });
      expect(stream.status).toBe(200);
      let live = "";
      const reading = (async () => { const decoder = new TextDecoder(); try { for await (const chunk of stream.body as any) live += decoder.decode(chunk, { stream: true }); } catch { /* aborted */ } })();
      const events = () => live.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5).trim()))
        .filter(frame => frame.kind === "runtime" && frame.event?.threadId === bot.threadId).map(frame => frame.event as { type: string; message?: string; stopReason?: string; model?: string });
      try {
        expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "say done", threadId: bot.threadId })).status).toBeLessThan(300);
        await expect.poll(() => events().some(event => event.type === "turn.completed"), { timeout: 60_000 }).toBe(true);
        await new Promise(resolve => setTimeout(resolve, 1500));
      } finally { abort.abort(); await reading; }
      const seen = events().filter(event => ["session.started", "runtime.error", "turn.completed"].includes(event.type))
        .map(event => ({ type: event.type, message: event.message?.startsWith("Grok could not switch to fake-model") ? "the switch failure" : event.message, stopReason: event.stopReason, model: event.model }));
      expect(seen, "the owner's live stream shows the pin failure as it is").toEqual([
        { type: "session.started", message: undefined, stopReason: undefined, model: undefined },
        { type: "runtime.error", message: "the switch failure", stopReason: undefined, model: undefined },
        { type: "turn.completed", message: undefined, stopReason: "rpc_error", model: undefined },
      ]);
    } finally { await fixture.close(); }
  }, 240_000);
  // W-NULLSTOP-BOX (SITES r35 row drivers/boxagent.ts:364, carried r36-r45 as "needs a real box"): the Computer engine ends every
  // finished box run with stopReason null (boxagent.ts:364). The booted server runs the real driver; only the box provider's HTTP API
  // is a scripted fake inside the server process (the same shape cloud-computer-boot-105.test.ts scripts), so the row runs offline.
  // The owner turn provisions its box, the box finishes with a reply, and the stored strict row must be that reply, not the held line.
  it("W-NULLSTOP-BOX an ordinary Computer (box) owner turn stores its reply byte for byte, not the held-back line", () => boxTurn(false), 240_000);
  it("keeps a second chat on the new Box when viewer lookup fails", () => boxTurn(true), 240_000);

  async function boxTurn(panelFirst: boolean) {
    const REPLY = "done from the fixture box";
    const { fixture, api } = await bootEngine("boxAgent", "fake-codex-app-server.ts", { BOX_TOKEN: "box-fixture-key" }, `
      cfg.box = { token: 'box-fixture-key' };
      cfg.instances.enginefake.config = { pollMs: 50 };
      const realFetch = globalThis.fetch;
      let joins = 0;
      const panelFirst = ${panelFirst};
      const trace = join(process.env.MURAGE_DATA_DIR, 'box-requests');
      const record = line => writeFileSync(trace, line + '\\n', { flag: 'a' });
      const prompt = Promise.withResolvers();
      const retry = Promise.withResolvers();
      if (panelFirst) {
        const dns = (await import('node:dns/promises')).default;
        const lookup = dns.lookup;
        dns.lookup = async (host, opts) => {
          if (host !== 'desktop.example') return lookup(host, opts);
          if (joins === 1) {
            await prompt.promise;
            record('lookup failed');
            throw new Error('no address');
          }
          retry.resolve();
          return [{ address: '1.1.1.1' }];
        };
        (await import('node:module')).syncBuiltinESMExports();
      }
      const fakeBox = { id: 'box-fixture', name: '', state: 'ready' };
      const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      globalThis.fetch = async (input, init) => {
        const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const prefix = 'https://ascii.dev/api/box/v1';
        if (!href.startsWith(prefix)) return realFetch(input, init);
        const path = href.slice(prefix.length).split('?')[0];
        const method = String(init?.method ?? 'GET').toUpperCase();
        if (panelFirst) record(method + ' ' + path);
        if (path === '/boxes' && method === 'GET') return reply({ boxes: fakeBox.name ? [fakeBox] : [] });
        if (path === '/boxes' && method === 'POST') return reply({ box: fakeBox });
        if (path === '/boxes/box-fixture' && method === 'PATCH') { fakeBox.name = JSON.parse(String(init.body)).name; return reply({ box: fakeBox }); }
        if (path === '/boxes/box-fixture') return reply({ box: fakeBox });
        if (path === '/boxes/box-fixture/commands') return reply({ exitCode: 0, stdout: '', stderr: '' });
        if (path === '/boxes/box-fixture/desktop') {
          joins++;
          return reply({ desktopUrl: joins > (panelFirst ? 2 : 1) ? '/api/bots' : panelFirst ? 'https://desktop.example/view' : 'https://1.1.1.1/fixture' });
        }
        if (path === '/boxes/box-fixture/events') return reply({ events: [] });
        if (path === '/boxes/box-fixture/prompt') {
          prompt.resolve();
          return reply({ promptRun: { id: 'prompt-fixture' } });
        }
        if (panelFirst && path === '/boxes/box-fixture/prompts/prompt-fixture') await retry.promise;
        if (path === '/boxes/box-fixture/prompts/prompt-fixture') return reply({ promptRun: { status: 'finished', result: ${JSON.stringify(REPLY)} } });
        if (path === '/boxes/box-fixture/interrupt') return reply({ ok: true });
        return reply({ error: 'not scripted' }, 404);
      };
    `);
    try {
      const made = await api("POST", "/api/bots", { name: "Null stop box fixture", modelSelection: { instanceId: "enginefake", model: "claude-fable-5" } });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const bot = made.body.bot as { id: string; threadId: string };
      expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "cloud", browser: false, composio: false })).status).toBe(200);
      const computer = `/api/bots/${bot.id}/computer`;
      const requests = () => readFileSync(join(fixture.info.dataDir, "box-requests"), "utf8").trim().split("\n");
      const panel = panelFirst && api("POST", computer + "/provision", {});
      if (panel) await expect.poll(requests, { timeout: 15_000 }).toContain("POST /boxes/box-fixture/desktop");
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "say done", threadId: bot.threadId })).status).toBeLessThan(300);
      if (panel) {
        const result = await panel;
        expect(requests().filter(line => line.startsWith("DELETE ") || line.endsWith("/stop"))).toEqual([]);
        expect(requests()).toContain("lookup failed");
        expect(result.body.error).toMatch(/desktop link could not be created/);
        expect(result.body.joinUrl).toBeUndefined();
        expect(await api("POST", computer + "/join", {})).toMatchObject({
          status: 200, body: { joinUrl: "https://desktop.example/view", state: "ready" },
        });
        expect(requests().filter(line => line === "POST /boxes")).toHaveLength(1);
      }
      const ownerRead = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages
        .filter((row: { role: string; kind: string }) => row.role === "bot" && row.kind === "text").map((row: { text: string }) => row.text) as string[];
      await expect.poll(ownerRead, { timeout: 60_000 }).toContain(REPLY);
      await expect.poll(async () => (await api("GET", "/api/bots")).body.bots.find((row: { id: string }) => row.id === bot.id)?.busy, { timeout: 30_000 }).toBeFalsy();
      // the stored (strict) row is released at the box run's end, not left as the held-back line
      await expect.poll(() => storedRows(fixture.info.dataDir, bot.threadId), { timeout: 15_000 }).toEqual([{ text: REPLY, ownerMasked: undefined }]);
      const joined = await api("POST", `/api/bots/${bot.id}/computer/join`, {});
      expect(joined).toMatchObject({ status: 200, body: { joinUrl: null, state: "ready" } });
    } finally { await fixture.close(); }
  }
});

/** The thread's stored (strict) bot text rows, Murage's own lines left out. */
function storedRows(dataDir: string, threadId: string) {
  const db = new DatabaseSync(join(dataDir, "messages.db"), { readOnly: true });
  try {
    return db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'bot' ORDER BY rowid").all(threadId)
      .map(row => JSON.parse(String(row.json))).filter((row: { kind: string; murageLine?: true }) => row.kind === "text" && !row.murageLine)
      .map((row: { text: string; ownerMasked?: true }) => ({ text: row.text, ownerMasked: row.ownerMasked }));
  } finally { db.close(); }
}
