// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// FLUXKEYWORDS and FLUXIMAGEFAST on a booted server. An expired or blocked Flux key ends the turn on one plain line after one call,
// and sending again after the key works answers. The image model Flux ends in January is offered nowhere, but a saved pick stays.
import { setupThreadFacts } from "./setup.ts";
import { creditAnswers } from "./testing/flux-credit-answers.ts";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { BLOCKED_LINE, EXPIRED_LINE, FLUX_KEY_ANSWERS } from "./testing/flux-key-refusals.ts";
import { gatewayBusyLine, type GatewayBusyReason } from "./limit-continuation.ts";
import { chatAnswers, otherAnswers } from "./testing/flux-turn-answers.ts";
import * as room from "./testing/gateway-busy-resend-fixture.ts";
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

const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
async function send(bot: any, text: string) {
  const before = (await messages(bot.threadId)).length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(async () => (await messages(bot.threadId)).slice(before).some(m => m.role === "bot" && ((m.kind === "text" && m.text) || m.tool?.ok === false)), { timeout: 30_000 }).toBe(true);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((row: any) => row.id === bot.id)?.tasks?.find((task: any) => task.threadId === bot.threadId)?.busy, { timeout: 15_000 }).toBe(false);
}
const attention = (threadId: string, messageId: string) => expect.objectContaining({
  title: "Provider needs attention", link: expect.objectContaining({ threadId, messageId }),
});
const inbox = async () => (await api("GET", "/api/inbox?view=all")).body.items;

it.each(otherAnswers("msg").filter(a => a.name === "balance" || a.name === "budget"))("Claude through Flux Messages keeps $name in Chief setup and Inbox", async ({ body, reason }) => {
  await launch(`
    process.env.FAKE_CLAUDE_MODE = "api-error";
    process.env.FAKE_CLAUDE_API_ERROR = ${JSON.stringify(`API Error: 402 ${JSON.stringify(body)}`)};
  `);
  try {
    const setup = async () => (await api("GET", "/api/setup")).body;
    const before = await setup();
    expect(before.steps).toContainEqual(expect.objectContaining({ id: "flux", done: true }));
    const modelSelection = { instanceId: "verification", model: "flux-auto", connectionId: "h145-flux" };
    const chief = (await api("PATCH", `/api/bots/${before.chiefBotId}`, { modelSelection, computer: "off", browser: false, composio: false })).body.bot;
    expect(chief).toMatchObject({ chiefOfStaff: true, modelSelection });
    await send(chief, "check this");
    const error = (await messages(chief.threadId)).find(m => m.tool?.ok === false);
    expect(error.tool.busy?.reason).toBe(reason);
    expect(error.tool.providerError?.fluxBudget).toBeUndefined();
    const step = (await setup()).steps.find((s: { id: string }) => s.id === "flux");
    expect(step).toMatchObject({ done: false, status: "blocked", block: { reason: "payment-required" } });
    expect(await inbox()).toContainEqual(attention(chief.threadId, error.id));

    const chat = { ...modelSelection, instanceId: "openaiCompat" };
    expect((await api("PATCH", `/api/bots/${chief.id}`, { modelSelection: chat })).status).toBe(200);
    writeFileSync(join(fixture.info.dataDir, "h145-key-answer.txt"), JSON.stringify(chatAnswers.find(a => a.name === "paid model")));
    await send(chief, "check access");
    const denied = (await messages(chief.threadId)).findLast(m => m.tool?.ok === false);
    expect(denied.id).not.toBe(error.id);
    expect(await inbox()).toContainEqual(attention(chief.threadId, denied.id));
    expect((await setup()).steps).toContainEqual(expect.objectContaining({ id: "flux", done: true }));
  } finally { await fixture.close(); }
});

describe.skipIf(process.platform === "win32")("a Flux key that expired or is blocked", () => {
  beforeAll(() => launch(), 60_000);
  afterAll(async () => { await fixture?.close(); });
  const calls = () => { const file = join(fixture.info.dataDir, "h145-router-calls.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).filter(line => JSON.parse(line).stream !== false).length : 0; };
  it.each(chatAnswers)("Flux Chat answer: $name", async ({ name, reason, status, headers, body }) => {
    const bot = (await api("POST", "/api/bots", { name: `Answer ${name}`, modelSelection: { instanceId: "openaiCompat", model: "flux-auto", connectionId: "h145-flux" } })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    writeFileSync(join(fixture.info.dataDir, "h145-key-answer.txt"), JSON.stringify({ status, headers, body }));
    const before = calls();
    await send(bot, "a message to keep");
    const errors = (await messages(bot.threadId)).filter(m => m.tool?.ok === false);
    expect(errors.map(m => m.tool.busy?.reason)).toEqual([reason]);
    expect(calls() - before).toBe(1);
    const tool = errors[0].tool;
    expect(tool.name).toBe(`error: ${gatewayBusyLine("Flux", reason as GatewayBusyReason)}`);
    expect(JSON.stringify(tool)).not.toMatch(/account_disputed|key_expired|Garden|provider says|LiteLLM|x-api-key|\/v1\/models/i);
    if (status === 402 || status === 403 || reason === "keyRevoked") expect(await inbox()).toContainEqual(attention(bot.threadId, errors[0].id));
    if (reason === "keyBudget" || reason === "credit") {
      expect(tool.providerError).toMatchObject({ provider: "flux-router", fluxBudget: true, httpStatus: 402, kind: reason === "credit" ? "credits" : "payment" });
      expect(tool.providerError.providerSaid).toBeUndefined();
      expect(tool.providerError.fluxDecision?.reason).toBe(reason);
    }
    if (["unresolved", "creditHold", "creditReview", "accountDisputed"].includes(reason)) {
      expect(tool.providerError).toBeUndefined();
      expect(JSON.stringify(tool)).not.toMatch(/top up|add credit|billing|needs payment|fluxBudget/i);
    }
  });
  it.each(creditAnswers)("Flux credit transcript and Needs you $name", async ({ chat, reason, name }) => {
    const bot = (await api("POST", "/api/bots", { name: `Example ${name}`, modelSelection: { instanceId: "openaiCompat", model: "flux-auto", connectionId: "h145-flux" } })).body.bot;
    const answer = join(fixture.info.dataDir, "h145-key-answer.txt");
    writeFileSync(answer, JSON.stringify({ status: 402, body: chat }));
    const before = calls();
    await send(bot, "try this");
    const rows = await messages(bot.threadId);
    const errors = rows.filter(m => m.tool?.ok === false);
    expect(errors.map(m => m.tool.busy?.reason)).toEqual([reason]);
    expect(calls() - before).toBe(1);
    if (reason !== "credit") {
      expect(setupThreadFacts(rows).refusal).toBeNull();
      expect(errors[0].tool.name).toMatch(reason === "creditReview" ? /support@fluxrouter.ai/ : /check your credit/);
      expect(JSON.stringify(errors)).not.toMatch(/top up|add credit|billing|fluxBudget/i);
      writeFileSync(answer, "");
      await send(bot, "try this");
      expect(calls() - before).toBe(2);
      expect((await messages(bot.threadId)).some(m => m.text?.includes("fixture reply flux-auto"))).toBe(true);
    } else {
      expect(setupThreadFacts(rows).refusal?.refusal.httpStatus).toBe(402);
    }
  });

  it.each(creditAnswers)("Flux credit Chief setup and Inbox $name", async ({ chat, reason }) => {
    const setup = async () => (await api("GET", "/api/setup")).body;
    const modelSelection = { instanceId: "openaiCompat", model: "flux-auto", connectionId: "h145-flux" };
    const chief = (await api("PATCH", `/api/bots/${(await setup()).chiefBotId}`, { modelSelection, computer: "off", browser: false, composio: false })).body.bot;
    writeFileSync(join(fixture.info.dataDir, "h145-key-answer.txt"), JSON.stringify({ status: 402, body: chat }));
    await send(chief, "check this");
    const error = (await messages(chief.threadId)).findLast(m => m.tool?.ok === false);
    const step = (await setup()).steps.find((s: { id: string }) => s.id === "flux");
    const item = (await api("GET", "/api/inbox?view=all")).body.items.find((i: any) => i.link?.messageId === error.id);
    expect({ payment: step.block?.reason === "payment-required", summary: item?.summary }).toEqual({
      payment: reason === "credit",
      summary: reason === "credit" ? expect.any(String) : expect.stringMatching(reason === "creditReview" ? /support@fluxrouter.ai/ : /check your credit/),
    });
    if (reason !== "credit") expect(item.summary).not.toMatch(/top up|billing|add credit/i);
  });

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
  it.each([["blocked", BLOCKED_LINE], ["januaryExpired", EXPIRED_LINE], ["free model", "That model isn't on your plan."]] as const)("%s after a step has run: the line still says to ask only for what's left", async (name, line) => {
    const answer = join(fixture.info.dataDir, "h145-key-answer.txt"), first = join(fixture.info.dataDir, "h145-tool-first.txt");
    const bot = (await api("POST", "/api/bots", { name: `After ${name}`, modelSelection: { instanceId: "openaiCompat", model: "flux-auto", connectionId: "h145-flux" } })).body.bot;
    writeFileSync(answer, JSON.stringify(name === "free model" ? chatAnswers.find(a => a.name === name) : FLUX_KEY_ANSWERS[name])); writeFileSync(first, "");
    try {
      await send(bot, "do a step, then go on");
      const errors = (await messages(bot.threadId)).filter(m => m.tool?.ok === false && m.tool.name.startsWith("error:"));
      expect(errors.map(m => m.tool.name)).toEqual([`error: ${line} The steps so far already ran, so ask only for what's left.`]);
    } finally { rmSync(first, { force: true }); writeFileSync(answer, ""); }
  }, 90_000);
});

describe("Fuigo room answers", () => {
  beforeAll(() => room.startFixture(false), 60_000);
  afterAll(async () => { await room.fixture?.close(); });

  it.each(chatAnswers.filter(a => ["check", "check prepaid", "dispute", "dated", "budget"].includes(a.name)))("one room refusal for $name", async ({ name, status, headers, body, reason }) => {
    const { bot } = await room.api("POST", "/api/bots", { name: "Reader", modelSelection: { instanceId: "refusing", model: "flux-auto" } });
    await room.api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const { group } = await room.api("POST", "/api/groups", { name: "Reading room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "everyone" } } });
    const { type, message } = body.error;
    const upstream = { http_status: status, hold_reason: new Headers(headers).get("x-flux-hold-reason") ?? undefined,
      type: type !== "None" ? type : status === 401 ? "authentication_error" : undefined };
    const lead = status === 401 ? "Unauthorized (401) from /v1/responses" : "API error (status 402 Payment Required)";
    const data = { message: `${lead}: ${type}: ${message}\n\n  Model:     flux-auto`, upstream,
      ...(status === 401 ? { error_kind: "auth" } : { http_status: status, error_kind: "api" }) };
    const log = room.flag(`${name}.jsonl`);
    writeFileSync(room.flag("busy-script.json"), JSON.stringify({ log, refusal: { rpcError: { code: -32000, message: "Internal error", data } } }));
    await room.api("POST", `/api/groups/${group.id}/messages`, { threadId: group.threadId, text: room.words });
    await expect.poll(() => existsSync(log), { timeout: 15_000 }).toBe(true);
    await expect.poll(async () => (await room.api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.id === group.id)?.working, { timeout: 15_000 }).toBe(false);
    const errors = (await room.api("GET", `/api/threads/${group.threadId}/messages?limit=100`)).messages.filter((row: any) => row.tool?.ok === false) as any[];
    expect(errors.map(row => row.tool.name)).toEqual([`error: ${gatewayBusyLine("Flux", reason as GatewayBusyReason)}`]);
    expect(JSON.stringify(errors)).not.toMatch(/top up|billing page|account_disputed|key_expired|API error|Unauthorized/i);
    if (status === 402) expect((await room.api("GET", "/api/inbox?view=all")).items).toContainEqual(attention(group.threadId, errors[0].id));
    if (reason === "keyBudget") expect(errors[0].tool.providerError).toMatchObject({ kind: "payment", provider: "flux-router", fluxBudget: true });
    else expect(errors[0].tool.providerError).toBeUndefined();
  });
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
