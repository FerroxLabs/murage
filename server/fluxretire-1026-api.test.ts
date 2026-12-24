// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-RULING r245 on a booted server, POST /api/bots/:id/messages through a Flux connection. A bot saved on a retiring pin keeps
// working on it until Flux ends it; then Flux's 410 (X-Flux-Error: model_retired) is one plain line, sent once, and the bot can be changed.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { ROUTER_FIXTURE } from "./testing/h145-router-fixture.ts";

const OLD = "flux-pinned-kimi-k2-6";
const LINE = "Flux no longer offers this model. Pick a different model for this bot. Your message is kept.";
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const botRow = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);
const calls = (model: string) => { const file = join(fixture.info.dataDir, "h145-router-calls.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)).filter(call => call.model === model) : []; };
async function send(bot: any, text: string) {
  const before = (await messages(bot.threadId)).length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(async () => (await messages(bot.threadId)).slice(before).some(m => m.role === "bot" && ((m.kind === "text" && m.text) || m.tool?.ok === false)), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await botRow(bot.id))?.tasks?.find((task: any) => task.threadId === bot.threadId)?.busy, { timeout: 15_000 }).toBe(false);
}

describe.skipIf(process.platform === "win32")("a bot saved on a Flux model that ends", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: ROUTER_FIXTURE });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    writeFileSync(join(fixture.info.dataDir, "h145-plan.txt"), "paid");
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(["h145-flux", "legacy-flux"])("%s: works until Flux ends it, then one plain line, one call, and a new pick answers", async connectionId => {
    const ended = join(fixture.info.dataDir, "h145-ended.txt");
    writeFileSync(ended, "");
    const bot = (await api("POST", "/api/bots", { name: `Retiring ${connectionId}`, modelSelection: { instanceId: "openaiCompat", model: OLD, connectionId } })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    await send(bot, "before it ends");
    expect((await messages(bot.threadId)).some(m => m.kind === "text" && String(m.text).includes(`fixture reply ${OLD}`))).toBe(true);
    // nobody's model is switched for them
    expect((await botRow(bot.id)).modelSelection).toMatchObject({ connectionId, model: OLD });

    writeFileSync(ended, OLD);
    const before = calls(OLD).length;
    await send(bot, "after it ends");
    const errors = (await messages(bot.threadId)).filter(m => m.tool?.ok === false);
    expect(errors.map(m => m.tool.name)).toEqual([`error: ${LINE}`]);
    expect(errors[0].tool.providerError).toBeUndefined();
    await expect.poll(async () => (await messages(bot.threadId)).find(m => m.tool?.ok === false)?.tool?.busy?.reason, { timeout: 10_000 }).toBe("modelRetired");
    expect(calls(OLD).slice(before)).toHaveLength(1);
    expect((await botRow(bot.id)).modelSelection).toMatchObject({ connectionId, model: OLD });

    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "openaiCompat", model: "flux-pinned-kimi-k3-1", connectionId } })).status).toBe(200);
    await send(bot, "on the new one");
    expect((await messages(bot.threadId)).some(m => m.kind === "text" && String(m.text).includes("fixture reply flux-pinned-kimi-k3-1"))).toBe(true);
  }, 120_000);

  // The strict check the bot tools and approved held changes use, with no connection and no live list naming the pin.
  it("a retiring pin is no new pick, but the bot that has it can still change something else", async () => {
    const instanceId = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").instanceId;
    const saved = { instanceId, model: "flux-pinned-kimi-k2-groq" };
    const refused = await api("POST", "/api/bots", { name: "New pick", modelSelection: saved, requireAvailableModel: true });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    const bot = (await api("POST", "/api/bots", { name: "Saved pick", modelSelection: saved })).body.bot;
    const kept = await api("PATCH", `/api/bots/${bot.id}`, { name: "Renamed", modelSelection: saved, requireAvailableModel: true });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body.bot).toMatchObject({ name: "Renamed", modelSelection: saved });
  }, 60_000);
});
