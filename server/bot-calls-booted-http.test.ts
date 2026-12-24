// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean 12-09 audit H24 and H25 on the booted server (node server/index.ts through the index harness), so the No limits answer,
// the call history, the Emergency save and the quiet-hours check all come from production wiring: a webhook's test delivery is
// the fact (routines -> botCallRunFacts -> botCalls.fact), the owner declines over HTTP, the switch is PUT over HTTP, and
// GET /api/calls/:id shows the decision receipt. The fake Flux broker answers the calendar (no Google Calendar: free).
// H25: the per-rule cooldown holds at No limits. H24: a Tier A rule's Emergency switch saves and rings in quiet hours.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
vi.hoisted(() => { process.env.MURAGE_TEST_FAKE_FLUX_BROKER = "1"; });
import { BASE, DESKTOP_HEADERS, desktopApi } from "./testing/index-harness.ts";
import { openSse } from "./testing/sse.ts";
import { raiseLevel } from "./testing/raise-level.ts";

// a status check that prints the reply body when it fails
const okCall = async (method: string, path: string, body?: unknown, status = 200) => {
  const r = await desktopApi(method, path, body);
  expect({ status: r.status, body: r.status === status ? "ok" : r.body }).toEqual({ status, body: "ok" });
  return r;
};

type Call = { intentId: string; botId: string; createdAt: number; rangAt: number | null; endedAt: number | null; state: string; outcome: string | null; factKind: string; receipt: { steps: Array<{ check: string; result: string }> } };
const callsOf = async (): Promise<Call[]> => (await desktopApi("GET", "/api/calls/history?limit=100")).body.items;

async function botWithWebhookRule(name: string) {
  const bot = (await desktopApi("POST", "/api/bots", { name })).body.bot;
  const hook = await okCall("POST", "/api/webhooks", { name: `${name} hook`, prompt: "Look at the build event.", botId: bot.id, runOn: "ember", eventTypes: ["build.failed"] }, 201);
  const webhookId = hook.body.webhook.id as string;
  const put = await okCall("PUT", `/api/bots/${bot.id}/calls/rules`, { enabled: true, rules: [{ kind: "webhook", params: { routineId: webhookId, eventType: "build.failed" }, how: "ring", enabled: true }] });
  // precondition: the bot has a voice, so only the decision under test can make a call text
  expect((await desktopApi("GET", `/api/bots/${bot.id}/calls/rules`)).body.voice).toBe(true);
  const ruleId = (put.body.rules as Array<{ id: string; kind: string }>).find((r) => r.kind === "webhook")!.id;
  const seen = new Set<string>();
  // one test delivery = one webhook fact = one call intent of this rule; returns that call once it has a decision
  const deliver = async (): Promise<Call> => {
    for (const c of await callsOf()) seen.add(c.intentId);
    const sent = await desktopApi("POST", `/api/webhooks/${webhookId}/test`);
    expect({ status: sent.status < 300, body: sent.status < 300 ? "ok" : sent.body }).toEqual({ status: true, body: "ok" });
    let call: Call | undefined;
    await expect.poll(async () => {
      call = (await callsOf()).find((c) => !seen.has(c.intentId) && c.factKind === "webhook.event");
      return call && call.state !== "pending" && call.state !== "deciding" ? call.state : undefined;
    }, { timeout: 15_000, interval: 200 }).toBeDefined();
    seen.add(call!.intentId);
    return call!;
  };
  return { bot, webhookId, ruleId, deliver };
}

// a voice source and a ringing device (an open desktop event stream), so only the decision under test can make a call text
let sse: Awaited<ReturnType<typeof openSse>>;
beforeAll(async () => {
  await okCall("POST", "/api/provider-connections/mutate", { action: "create", preset: "openai", label: "Calls voice fixture", key: "fixture-voice-key" });
  await okCall("PUT", "/api/config", { tts: { provider: "flux" } });
  sse = await openSse(`${BASE}/api/events`, DESKTOP_HEADERS);
});
afterAll(() => sse?.close());

it("H25 on the booted server: at No limits a declined call's rule cools down, so the next delivery texts", async () => {
  const a = await botWithWebhookRule("Cooldown bot");
  // No limits as the owner sets it (the bot's own level, which the calls world reads)
  const raised = await raiseLevel(desktopApi, a.bot.id, { noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true });
  expect({ status: raised.status, body: raised.status === 200 ? "ok" : raised.body }).toEqual({ status: 200, body: "ok" });
  const first = await a.deliver();
  expect(first.state).toBe("ringing");
  await okCall("POST", `/api/calls/${first.intentId}/decline`, {});
  const second = await a.deliver();
  const history = JSON.stringify((await callsOf()).filter((c) => c.botId === a.bot.id).map(({ intentId, state, outcome, createdAt, rangAt, endedAt, receipt }) => ({ intentId, state, outcome, createdAt, rangAt, endedAt, steps: receipt.steps })));
  expect({ state: second.state, outcome: second.outcome, last: second.receipt.steps.at(-1) }, history).toEqual({ state: "done", outcome: "texted", last: { check: "cooldown", result: "cooling" } });
}, 120_000);

it("H24 on the booted server: in quiet hours a standing rule texts until its Emergency switch is saved, then it rings", async () => {
  // quiet from an hour ago to an hour from now (UTC, wraps past midnight); no call of another test is left ringing (a live call would make this rule text for a different reason)
  for (const c of await callsOf()) if (c.state === "ringing") await okCall("POST", `/api/calls/${c.intentId}/decline`, {});
  await okCall("PUT", "/api/config", { notifications: { quietHours: { enabled: true, start: new Date(Date.now() - 3600_000).toISOString().slice(11, 16), end: new Date(Date.now() + 3600_000).toISOString().slice(11, 16), timeZone: "UTC" } } });
  try {
    const b = await botWithWebhookRule("Emergency bot");
    const before = await b.deliver();
    expect({ state: before.state, outcome: before.outcome }).toEqual({ state: "done", outcome: "texted" });
    const on = await desktopApi("PUT", `/api/bots/${b.bot.id}/calls/rules`, { emergency: { ruleId: b.ruleId, on: true } });
    const saved = (await desktopApi("GET", `/api/bots/${b.bot.id}/calls/rules`)).body.rules.find((r: { id: string }) => r.id === b.ruleId);
    expect({ status: on.status, emergency: saved?.emergency }).toEqual({ status: 200, emergency: true });
    const after = await b.deliver();
    expect({ state: after.state, quiet: after.receipt.steps.find((s) => s.check === "quiet") }).toEqual({ state: "ringing", quiet: { check: "quiet", result: "emergency" } });
  } finally { await okCall("PUT", "/api/config", { notifications: { quietHours: { enabled: false, start: "00:00", end: "06:00", timeZone: "UTC" } } }); }
}, 120_000);
