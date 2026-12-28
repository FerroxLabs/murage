// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A chat on the owner's own OpenAI key whose model OpenAI has ended (gpt-5, 2026-12-11), on a booted server: the message stops with one
// sentence. It never runs on the bot's own engine, which another account may pay for.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const LINE = "OpenAI has ended gpt-5, so nothing was sent: pick gpt-6.2-sol, its successor on the same connection, to go on.";
const bank = JSON.stringify([{ id: "c-oa", preset: "openai", label: "Own key", enabled: true, key: "FAKE_OWN_KEY_1028", revision: "r1" }, { id: "c-mi", preset: "mistral", label: "Own Mistral key", enabled: true, key: "FAKE_MISTRAL_KEY_1028", revision: "r1" }]);
let fixture: VerificationServer, headers: Record<string, string>, starter: string;
const file = (name: string) => join(fixture.info.dataDir, name);
async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
const offer = async (...ids: string[]) => { writeFileSync(file("models.json"), JSON.stringify({ data: ids.map(id => ({ id, object: "model" })) })); expect((await api("POST", "/api/provider-connections/c-oa/refresh", {})).status).toBe(200); };
/** Mistral's answer to the list request; null: no answer, so the stored list stays and counts as old. */
const mistral = async (rows: Record<string, unknown>[] | null) => {
  writeFileSync(file("mistral.json"), rows ? JSON.stringify({ data: rows.map(row => ({ object: "model", capabilities: { completion_chat: true }, ...row })) }) : "");
  return (await api("POST", "/api/provider-connections/c-mi/refresh", {})).status;
};
const sent = () => existsSync(file("sent.txt")) ? readFileSync(file("sent.txt"), "utf8") : "";
const turns = () => existsSync(fixture.fixtureTurnLogPath) ? readFileSync(fixture.fixtureTurnLogPath, "utf8") : "";

describe.skipIf(process.platform === "win32")("a chat on an ended model", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: ["answered on the bot's engine"] }, env: { MURAGE_MODEL_PROVIDER_CONNECTIONS: bank } as Record<string, string>, instrumentationSource: `
      import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
      const dir = process.env.MURAGE_DATA_DIR, config = JSON.parse(readFileSync(dir + '/config.json', 'utf8'));
      config.instances = { ...config.instances, openaiCompat: { driver: 'openai-compat' } };
      writeFileSync(dir + '/config.json', JSON.stringify(config));
      const live = globalThis.fetch;
      globalThis.fetch = async (input, init) => { const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith('https://api.openai.com/v1/models')) return new Response(readFileSync(dir + '/models.json', 'utf8'), { headers: { 'content-type': 'application/json' } });
        if (url.startsWith('https://api.mistral.ai/v1/models')) { const list = readFileSync(dir + '/mistral.json', 'utf8'); return new Response(list, { status: list ? 200 : 503, headers: { 'content-type': 'application/json' } }); }
        if (url.startsWith('https://')) { appendFileSync(dir + '/sent.txt', url + '\\n'); throw new Error('blocked in this fixture'); }
        return live(input, init); };
    ` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string }).secret };
    starter = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("stops with one sentence naming the model and its successor; nothing is sent and the choice stays", async () => {
    await offer("gpt-5", "gpt-6.2-sol");
    const bot = (await api("POST", "/api/bots", { name: "Own key chat", modelSelection: { instanceId: "verification", model: starter } })).body.bot;
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const pick = { instanceId: "openaiCompat", model: "gpt-5", connectionId: "c-oa" };
    const picked = await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: pick });
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    await offer("gpt-6.2-sol");
    const before = turns(), sentBefore = existsSync(file("sent.txt")) ? readFileSync(file("sent.txt"), "utf8") : "";
    const answer = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "private words for my own key" });
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 409, body: { error: LINE } });
    expect(turns()).toBe(before);
    expect(existsSync(file("sent.txt")) ? readFileSync(file("sent.txt"), "utf8") : "").toBe(sentBefore);
    const kept = (await api("GET", "/api/bots?messages=0")).body.bots.find((row: any) => row.id === bot.id).tasks.find((task: any) => task.threadId === bot.threadId);
    expect(kept.modelSelection).toMatchObject(pick);
  }, 60_000);

  it.each([
    ["the list no longer has it", [{ id: "mistral-large-latest" }]],
    ["the stored list is old", null],
    ["the row is switched off", [{ id: "devstral-medium-2507", active: false }]],
    ["the row is not for chat", [{ id: "devstral-medium-2507", capabilities: { completion_chat: false } }]],
  ] as const)("an ended Mistral model stops with one sentence and never moves to the bot's engine: %s", async (_name, later) => {
    expect(await mistral([{ id: "devstral-medium-2507" }])).toBe(200);
    const bot = (await api("POST", "/api/bots", { name: "Own Mistral chat", modelSelection: { instanceId: "verification", model: starter } })).body.bot;
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const pick = { instanceId: "openaiCompat", model: "devstral-medium-2507", connectionId: "c-mi" };
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: pick })).status).toBe(200);
    await mistral(later && [...later]);
    const before = turns(), sentBefore = sent();
    const answer = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "private words for my own key" });
    expect(answer, JSON.stringify(answer.body)).toMatchObject({ status: 409, body: { error: "Mistral has ended devstral-medium-2507, so nothing was sent: pick another model to go on." } });
    expect(turns()).toBe(before);
    expect(sent()).toBe(sentBefore);
  }, 60_000);

  it("a Mistral model that still works goes to the owner's own key, also while the stored list is old", async () => {
    expect(await mistral([{ id: "mistral-large-latest" }])).toBe(200);
    const bot = (await api("POST", "/api/bots", { name: "Own Mistral chat that works", modelSelection: { instanceId: "verification", model: starter } })).body.bot;
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "openaiCompat", model: "mistral-large-latest", connectionId: "c-mi" } })).status).toBe(200);
    await mistral(null);
    const before = turns(), sentBefore = sent();
    const answer = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "private words for my own key" });
    expect(answer.status, JSON.stringify(answer.body)).toBeLessThan(300);
    await expect.poll(() => sent().slice(sentBefore.length), { timeout: 20_000 }).toContain("https://api.mistral.ai/");
    expect(turns()).toBe(before);
  }, 60_000);
});
