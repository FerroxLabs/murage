// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LEDGER-1026 H69 (q1026-small-email r4, ASTRA 43aeefa0ee test-evidence High), BOOTED server: the owner's 25-a-day rule is read and set
// through the real HTTP routes (index.ts EMAIL_OWNER_PREFIX -> emailOwnerRoute) on a bot whose address was set up through the real setup
// route. The child's fetch stands in for Flux (no network, no real key); the owner email credential arrives the way the shell hands it over
// (MURAGE_EMAIL_SECRETS). What the rule does to the bot's sends is witnessed in small-email-1026.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const key = "sk-flux-daily-cap-boot-fixture-0000000";
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    cfg.flux = { ...(cfg.flux ?? {}), apiKey: ${JSON.stringify(key)} };
    fs.writeFileSync(file, JSON.stringify(cfg));
    process.env.MURAGE_EMAIL_SECRETS = JSON.stringify({ owner: { token: 'owner-fixture-token', keyId: 'key_owner' }, bots: {} });
    const caps = { object: 'email.capabilities', enabled: true, available: true, account_state: 'active', terms_version: '2026-11-email-v1', limits: { max_inboxes: 5, inboxes_used: 0 } };
    const inbox = { id: 'ibx_1', address: 'juniper@murage.email', state: 'active', send_policy: 'auto', pause: null };
    const original = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const req = typeof input === 'string' || input instanceof URL ? null : input;
      const url = new URL(req ? req.url : String(input));
      if (url.hostname !== 'api.fluxrouter.ai' && url.hostname !== 'fluxrouter.ai') return original(input, init);
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase(), p = url.pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const answer = (status, value) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
      if (method === 'GET' && p === '/v1/email/capabilities') return answer(200, caps);
      if (method === 'POST' && p === '/api/desktop/bot-keys') return answer(201, { key: 'bot-email-key', key_id: 'key_bot' });
      if (method === 'POST' && p === '/v1/email/inboxes') return answer(201, { ...inbox, bot_id: body.bot_id });
      if (method === 'GET' && p === '/v1/email/inboxes/ibx_1') return answer(200, inbox);
      return answer(418, { error: 'unscripted', message: '' });
    };
    // the desktop shell's port: it is handed the surface secret, and it stores and acknowledges each email key save (its encrypted store)
    process.parentPort = { on: (_event, listener) => { process.on('message', data => listener({ data })); },
      postMessage: message => {
        if (message?.type === 'murage:desktop-secret') fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, 'parent-port-secret.txt'), String(message.secret), { mode: 0o600 });
        if (message?.type === 'murage:email-secrets-save') {
          const keyIds = [...Object.values(message.doc?.bots ?? {}).map(bot => bot.keyId), ...(message.doc?.owner ? [message.doc.owner.keyId] : [])];
          setImmediate(() => process.emit('message', { type: 'murage:email-secrets-saved', rev: message.rev, epoch: message.epoch, keyIds }));
        }
      } };
  ` });
  const secretPath = join(fixture.info.dataDir, "parent-port-secret.txt");
  for (let i = 0; i < 100 && !existsSync(secretPath); i++) await new Promise(done => setTimeout(done, 100));
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": readFileSync(secretPath, "utf8") };
}, 180_000);

afterAll(async () => { await fixture?.close(); });

it("H69 on the booted server: off by default, the owner turns it on over HTTP and it stays on; a body that is not on or off changes nothing", async () => {
  let status = await api("GET", "/api/email/status?refresh=1");
  for (let i = 0; i < 100 && status.body?.enabled !== true; i++) { await new Promise(done => setTimeout(done, 100)); status = await api("GET", "/api/email/status"); }
  expect(status.body, JSON.stringify(status.body)).toMatchObject({ enabled: true });
  const created = await api("POST", "/api/bots", { name: "Juniper" });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot.id as string;
  const setup = await api("POST", `/api/email/bots/${bot}/setup`, { username: "juniper", displayName: "Juniper" });
  expect(setup.status, JSON.stringify(setup.body)).toBe(200);
  expect((await api("GET", `/api/email/bots/${bot}`)).body).toMatchObject({ dailyCap: false });
  const on = await api("POST", `/api/email/bots/${bot}/daily-cap`, { cap: "on" });
  expect(on.status, JSON.stringify(on.body)).toBe(200);
  expect((await api("GET", `/api/email/bots/${bot}`)).body).toMatchObject({ dailyCap: true });
  expect((await api("POST", `/api/email/bots/${bot}/daily-cap`, { cap: true })).status).toBe(400);
  expect((await api("GET", `/api/email/bots/${bot}`)).body).toMatchObject({ dailyCap: true });
  expect((await api("POST", `/api/email/bots/${bot}/daily-cap`, { cap: "off" })).body).toMatchObject({ dailyCap: false });
});
