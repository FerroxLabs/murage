// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// FLUXKEYWORDS and FLUXIMAGEFAST on a booted server. An expired or blocked Flux key ends the turn on one plain line after one call,
// and sending again after the key works answers. The image model Flux ends in January is offered nowhere, but a saved pick stays.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { BLOCKED_LINE, EXPIRED_LINE, FLUX_KEY_ANSWERS } from "./testing/flux-key-refusals.ts";
import { ROUTER_FIXTURE } from "./testing/h145-router-fixture.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const launch = async (config = "") => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: ROUTER_FIXTURE + config });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
};

describe.skipIf(process.platform === "win32")("a Flux key that expired or is blocked", () => {
  beforeAll(() => launch(), 60_000);
  afterAll(async () => { await fixture?.close(); });
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
  const calls = () => { const file = join(fixture.info.dataDir, "h145-router-calls.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).filter(line => JSON.parse(line).stream !== false).length : 0; };
  async function send(bot: any, text: string) {
    const before = (await messages(bot.threadId)).length;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    await expect.poll(async () => (await messages(bot.threadId)).slice(before).some(m => m.role === "bot" && ((m.kind === "text" && m.text) || m.tool?.ok === false)), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((row: any) => row.id === bot.id)?.tasks?.find((task: any) => task.threadId === bot.threadId)?.busy, { timeout: 15_000 }).toBe(false);
  }
  it.each([["blocked", BLOCKED_LINE, "keyBlocked"], ["januaryBlocked", BLOCKED_LINE, "keyBlocked"], ["expired", EXPIRED_LINE, "keyExpired"], ["januaryExpired", EXPIRED_LINE, "keyExpired"]] as const)("%s: one plain line, one call, and the next message answers once the key works", async (name, line, reason) => {
    const answer = join(fixture.info.dataDir, "h145-key-answer.txt");
    const bot = (await api("POST", "/api/bots", { name: `Key ${name}`, modelSelection: { instanceId: "openaiCompat", model: "flux-auto", connectionId: "h145-flux" } })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    writeFileSync(answer, JSON.stringify(FLUX_KEY_ANSWERS[name]));
    const before = calls();
    await send(bot, "with the refused key");
    const errors = (await messages(bot.threadId)).filter(m => m.tool?.ok === false);
    expect(errors.map(m => m.tool.name)).toEqual([`error: ${line}`]);
    expect(errors[0].tool.providerError).toBeUndefined();
    await expect.poll(async () => (await messages(bot.threadId)).find(m => m.tool?.ok === false)?.tool?.busy?.reason, { timeout: 10_000 }).toBe(reason);
    expect(calls() - before).toBe(1);
    writeFileSync(answer, "");
    await send(bot, "with a key that works");
    expect((await messages(bot.threadId)).some(m => m.kind === "text" && String(m.text).includes("fixture reply flux-auto"))).toBe(true);
  }, 90_000);
  it.each([["blocked", BLOCKED_LINE], ["januaryExpired", EXPIRED_LINE]] as const)("%s after a step has run: the line still says to ask only for what's left", async (name, line) => {
    const answer = join(fixture.info.dataDir, "h145-key-answer.txt"), first = join(fixture.info.dataDir, "h145-tool-first.txt");
    const bot = (await api("POST", "/api/bots", { name: `After ${name}`, modelSelection: { instanceId: "openaiCompat", model: "flux-auto", connectionId: "h145-flux" } })).body.bot;
    writeFileSync(answer, JSON.stringify(FLUX_KEY_ANSWERS[name])); writeFileSync(first, "");
    try {
      await send(bot, "do a step, then go on");
      const errors = (await messages(bot.threadId)).filter(m => m.tool?.ok === false && m.tool.name.startsWith("error:"));
      expect(errors.map(m => m.tool.name)).toEqual([`error: ${line} The steps so far already ran, so ask only for what's left.`]);
    } finally { rmSync(first, { force: true }); writeFileSync(answer, ""); }
  }, 90_000);
});

/** These rows are about the time before Flux's last day for the model (shared/model-shutdowns.ts, 2027-01-04): the server's clock stops short of it. */
const imageConfig = (model?: string) => `
  { const now = Date.now, late = Math.max(0, now() - Date.parse('2027-01-03T12:00:00Z')); Date.now = () => now() - late; }
  { const cfg = JSON.parse(h145Fs.readFileSync(h145File, 'utf8')); cfg.imageGen = ${JSON.stringify({ enabled: true, connectionId: "model:h145-flux", ...(model ? { model } : {}) })}; h145Fs.writeFileSync(h145File, JSON.stringify(cfg)); }`;
const offered = (settings: any) => settings.catalog.models.map((model: any) => model.id) as string[];
const ENDED = "flux-image-fast";
describe.skipIf(process.platform === "win32")("the image model Flux ends in January, never picked here", () => {
  beforeAll(() => launch(imageConfig()), 60_000);
  afterAll(async () => { await fixture?.close(); });
  it("is in no list and is no new pick; the old ids Flux dropped are in none either", async () => {
    const settings = (await api("GET", "/api/images/settings")).body;
    expect(offered(settings)).toContain("flux-image-nano-banana-2");
    for (const id of [ENDED, "flux-image-flux", "flux-image-together-flux", "flux-image-gpt", "gpt-image-med"]) expect(offered(settings)).not.toContain(id);
    expect((await api("POST", "/api/images/settings", { connectionId: "model:h145-flux", model: ENDED })).status).toBe(400);
  }, 60_000);
});
describe.skipIf(process.platform === "win32")("the image model Flux ends in January, saved before", () => {
  beforeAll(() => launch(imageConfig(ENDED)), 60_000);
  afterAll(async () => { await fixture?.close(); });
  it("stays the pick under its name, takes other changes, and once changed is offered no more", async () => {
    const settings = (await api("GET", "/api/images/settings")).body;
    expect(settings.selected).toEqual({ connectionId: "model:h145-flux", model: ENDED });
    expect(settings.catalog.models.find((model: any) => model.id === ENDED)).toMatchObject({ label: "FLUX.2 (fast)", generate: true });
    const kept = await api("POST", "/api/images/settings", { enabled: true, dailyProbe: false });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(kept.body.selected.model).toBe(ENDED);
    const changed = await api("POST", "/api/images/settings", { connectionId: "model:h145-flux", model: "flux-image" });
    expect(changed.status).toBe(200);
    expect(offered(changed.body)).not.toContain(ENDED);
    expect((await api("POST", "/api/images/settings", { connectionId: "model:h145-flux", model: ENDED })).status).toBe(400);
  }, 60_000);
});
