// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlMurage, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
const fixtureName = "reading.json";
const api = async (method: string, route: string, body?: unknown, proof = headers) => {
  const response = await fetch(fixture.info.url + route, {
    method,
    headers: { ...proof, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as any };
};
async function identify() {
  const proof = await api("GET", "/api/desktop-secret", undefined, {});
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { turnLog: { replies: ["First plan reading", "Second plan reading"] }, instrumentationSource: `
    const fs = await import("node:fs");
    const { join } = await import("node:path");
    const path = name => join(process.env.MURAGE_DATA_DIR, name);
    if (process.platform !== "win32") {
      const shell = path("fixture-owner-shell");
      fs.writeFileSync(shell, '#!/bin/sh\\nexport PATH=/usr/bin:/bin\\nexec /bin/sh -c "$4"\\n', { mode: 0o700 });
      const { captureOwnerEnv } = await import(${JSON.stringify(new URL("./env-path.ts", import.meta.url).href)});
      const owner = await captureOwnerEnv({ shell });
      if (owner.capture !== "session") throw new Error("The fixture login shell could not be read");
    }
    const config = JSON.parse(fs.readFileSync(path("config.json"), "utf8"));
    config.flux ??= { apiKey: ["sk", "flux", "fixture", "only", "000000000"].join("-") };
    fs.writeFileSync(path("config.json"), JSON.stringify(config));
    const reading = () => fs.existsSync(path(${JSON.stringify(fixtureName)}))
      ? JSON.parse(fs.readFileSync(path(${JSON.stringify(fixtureName)}), "utf8")) : { spent: 0 };
    const original = globalThis.fetch;
    let last = 0;
    globalThis.fetch = (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname === "/v1/key/limits") {
        const { spent, offset = 0, plan, account = "fixture" } = reading();
        process.env.FAKE_CLAUDE_START_FRAMES = JSON.stringify(plan === undefined ? [] : [{
          type: "rate_limit_event",
          rate_limit_info: { status: plan === 100 ? "rejected" : "allowed", rateLimitType: "five_hour",
            utilization: plan / 100, resetsAt: Math.floor(Date.now() / 1000 / 3600) * 3600 + 7200 },
        }]);
        const real = new Date();
        const at = Date.UTC(real.getUTCFullYear(), real.getUTCMonth() + offset, 15, 12) + (Date.now() % 3_600_000);
        const now = new Date(last = Math.max(last + 1, at));
        const stamp = now.toISOString();
        const resets = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
        return Promise.resolve(Response.json({
          key_id: "fixture", key_monthly_budget_usd: null, key_monthly_token_limit: null, tokens_this_month: 0,
          spent_usd_this_month: 1, spend_basis: "customer_billed_sale", as_of: stamp, resets_at: resets.toISOString(),
          account_id: account, month: stamp.slice(0, 7), account_as_of: stamp, account_spent_usd_this_month: spent,
        }));
      }
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return original(input, init);
      return Promise.resolve(Response.json({}, { status: 404 }));
    };
  ` });
  await identify();
}, 60_000);

afterAll(async () => { await fixture?.close(); });

async function readSpend(spent: number | null, offset = 0, account?: string) {
  writeFileSync(join(fixture.info.dataDir, fixtureName), JSON.stringify({ spent, offset, account }));
  await api("POST", "/api/spend/check", {});
}
const limit = (monthlyLimitUsd: number) => api("PUT", "/api/spend/limit", { monthlyLimitUsd });
const preference = (enabled: boolean, thresholds?: string) => api("PUT", "/api/spend/warnings", { enabled, ...(thresholds ? { thresholds } : {}) });
const warnings = async () => (await api("POST", "/api/spend/warnings")).body;
const next = async () => (await warnings()).notices;

it("warns at 80, 95 and the actual Flux stop on the owner's existing limit", async () => {
  await limit(100);
  await readSpend(79);
  expect.soft(await next()).toEqual([]);
  await readSpend(80);
  expect.soft(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 80, limitUsd: 100, spentUsd: 80, stopped: false })]);
  expect.soft(await next()).toEqual([]);
  await readSpend(95);
  expect.soft(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 95 })]);
  await readSpend(100);
  expect.soft(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 100, stopped: true })]);
  expect(await next()).toEqual([]);
});

it("claims a jump from 70 to 100 once between two windows and a server restart", async () => {
  await limit(200);
  await readSpend(140);
  expect.soft(await next()).toEqual([]);
  await readSpend(200);
  const claims = await Promise.all([next(), next()]);
  expect.soft(claims.flat()).toEqual([expect.objectContaining({ kind: "flux", threshold: 100, stopped: true })]);
  await fixture.restart();
  await identify();
  await readSpend(200);
  expect(await next()).toEqual([]);
}, 60_000);

it("starts fresh on either limit edit and a new month, and keeps missing readings quiet", async () => {
  await limit(210);
  expect.soft(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 95 })]);
  await limit(180);
  expect.soft(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 100, stopped: true })]);
  await limit(180);
  expect.soft(await next()).toEqual([]);
  await readSpend(null, 1);
  expect.soft(await next()).toEqual([]);
  await readSpend(170, 1);
  expect.soft(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 80 })]);
  await readSpend(175, 1);
  expect(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 95 })]);
});

it("respects the switch without removing the Flux stop and applies Advanced thresholds", async () => {
  await limit(200);
  expect.soft((await preference(false)).body).toMatchObject({ enabled: false });
  await readSpend(195, 1);
  expect.soft(await next()).toEqual([]);
  await readSpend(200, 1);
  expect.soft(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 100, stopped: true })]);
  expect.soft(await next()).toEqual([]);
  await limit(280);
  expect.soft((await preference(true, "earlier")).body).toMatchObject({ enabled: true, thresholds: "earlier" });
  await readSpend(209.99, 1);
  expect.soft(await next()).toEqual([]);
  await readSpend(210, 1);
  expect.soft(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 75 })]);
  await readSpend(252, 1);
  expect(await next()).toEqual([expect.objectContaining({ kind: "flux", threshold: 90 })]);
});

it("refuses a second surface and never changes the saved Flux limit from a warning setting", async () => {
  const remote = { "x-murage-companion": "1" };
  expect.soft((await api("POST", "/api/spend/warnings", undefined, remote)).status).toBe(404);
  expect.soft((await api("PUT", "/api/spend/warnings", { enabled: false }, remote)).status).toBe(404);
  expect.soft((await api("PUT", "/api/spend/warnings", { enabled: false, monthlyLimitUsd: 900 })).status).toBe(400);
  expect((await api("GET", "/api/spend")).body.pause.limitUsd).toBe(280);
});

it("combines a real plan report with a Flux crossing and skips plans with no reading", async () => {
  await api("PUT", "/api/config", { profile: { name: "Plan fixture", email: "fixture@example.invalid" } });
  await preference(true, "standard");
  await limit(350);
  expect.soft(await next()).toEqual([]);
  const instances = (await api("GET", "/api/instances")).body.instances;
  const model = instances.find((item: any) => item.instanceId === "verification").models.options.find((item: any) => !item.id.includes("flux")).id;
  const open = async (label: string, plan: number, spent: number) => {
    writeFileSync(join(fixture.info.dataDir, fixtureName), JSON.stringify({ spent, offset: 1, plan }));
    await api("POST", "/api/spend/check", {});
    const { body: { bot } } = await api("POST", "/api/bots", { name: label, modelSelection: { instanceId: "verification", model } });
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "Read a plan report", threadId: bot.threadId })).status).toBe(202);
    expect(await runControlMurage(["wait", "--bot", bot.id, "--url", fixture.info.url])).toMatchObject({ status: "settled" });
    const report = (await api("GET", "/api/plan-usage")).body;
    expect(report.accounts.flatMap((row: any) => row.windows)).toContainEqual(expect.objectContaining({ usedPercent: plan }));
  };
  await open("Plan fixture one", 80, 280);
  expect.soft(await next()).toEqual([
    expect.objectContaining({ kind: "flux", threshold: 80 }),
    expect.objectContaining({ kind: "plan", provider: "Claude", threshold: 80, usedPercent: 80 }),
  ]);
  await open("Plan fixture two", 100, 280);
  expect.soft(await next()).toEqual([expect.objectContaining({ kind: "plan", provider: "Claude", threshold: 100 })]);
  expect(await next()).toEqual([]);
}, 60_000);

it("lets a current window claim while a stale window waits for the changed limit", async () => {
  await limit(220);
  expect.soft((await api("POST", "/api/spend/warnings", { limitUsd: 350, enabled: true, thresholds: "standard" })).status).toBe(409);
  expect((await api("POST", "/api/spend/warnings", { limitUsd: 220, enabled: true, thresholds: "standard" })).body.notices)
    .toContainEqual(expect.objectContaining({ kind: "flux", threshold: 100, stopped: true }));
});

it("sends an early warning at once to a computer whose Murage is in the background and owes one corner note", async () => {
  await limit(400);
  await readSpend(330, 1);
  const claim = async (focused: boolean) => (await api("POST", "/api/spend/warnings", { limitUsd: 400, enabled: true, thresholds: "standard", focused })).body;
  const early = expect.objectContaining({ kind: "flux", threshold: 80, spentUsd: 330 });
  expect.soft(await claim(false)).toMatchObject({ computer: [early], notices: [] });
  expect.soft(await claim(false)).toMatchObject({ computer: [], notices: [] });
  await fixture.restart();
  await identify();
  expect.soft(await claim(true)).toMatchObject({ computer: [], notices: [early] });
  expect(await claim(true)).toMatchObject({ computer: [], notices: [] });
  // The stop goes out the same way, once, and its note waits too.
  const stop = expect.objectContaining({ kind: "flux", threshold: 100, spentUsd: 400, stopped: true });
  await readSpend(400, 1);
  expect.soft(await claim(false)).toMatchObject({ computer: [stop], notices: [] });
  expect.soft(await claim(false)).toMatchObject({ computer: [], notices: [] });
  expect.soft(await claim(true)).toMatchObject({ computer: [], notices: [stop] });
  expect(await claim(true)).toMatchObject({ computer: [], notices: [] });
}, 60_000);

it("keeps a notice for each stopped chat and moves only the chat on screen to a plan", async () => {
  const instances = (await api("GET", "/api/instances")).body.instances;
  const instance = instances.find((row: any) => row.instanceId === "verification");
  const model = instance.models.options.find((row: any) => !row.id.includes("flux")).id;
  const plan = { instanceId: instance.instanceId, model };
  const flux = { instanceId: instance.instanceId, model: "flux-fast" };
  const { id: botId, threadId: work } = (await api("POST", "/api/bots", { name: "Aster", modelSelection: plan })).body.bot;
  expect((await api("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const personal = (await api("POST", `/api/bots/${botId}/tasks`, {})).body.bot.threadId;
  expect(personal).not.toBe(work);
  for (const [threadId, title] of [[work, "Work"], [personal, "Private"]]) {
    expect((await api("PATCH", `/api/bots/${botId}/tasks/${threadId}`, { title, modelSelection: flux })).status).toBe(200);
  }
  await limit(219);
  await readSpend(280, 1);
  expect.soft((await warnings()).stopped.chats).toEqual([]);

  const show = (threadId: string) => api("POST", `/api/bots/${botId}/tasks/${threadId}`);
  const refuse = async (threadId: string) => expect(await api("POST", `/api/bots/${botId}/messages`, { text: "Write a draft", threadId }))
    .toMatchObject({ status: 409, body: { code: "spend_limit", holds: [{ kind: "limit" }] } });
  const chat = (threadId: string, title: string) => expect.objectContaining({ stopped: true, chat: { botId, threadId, botName: "Aster", title } });
  await show(work);
  await refuse(work);
  await show(personal);
  await refuse(personal);
  const batch = await warnings();
  expect.soft(batch.notices).toEqual([chat(work, "Work"), chat(personal, "Private")]);
  expect.soft(batch.stopped.chats).toEqual([work, personal]);
  await refuse(work);
  expect.soft((await warnings()).notices).toEqual([]);

  const row = async (threadId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)
    .tasks.find((task: any) => task.threadId === threadId).modelSelection;
  const choose = (threadId: string, shownThreadId: string) => api("PATCH", `/api/bots/${botId}/tasks/${threadId}`, { modelSelection: plan, shownThreadId });
  // The chat's own billing check confirms its Claude plan while Flux is connected.
  expect.soft((await api("GET", `/api/instances?billingFor=${work}`)).body.subscriptions).toEqual(["verification"]);
  await show(work);
  expect.soft((await choose(personal, personal)).status).toBe(409);
  expect.soft((await choose(personal, work)).status).toBe(409);
  expect.soft(await row(personal)).toMatchObject(flux);
  expect.soft((await choose(work, work)).status).toBe(200);
  expect.soft(await row(work)).toMatchObject(plan);
  expect.soft(await row(personal)).toMatchObject(flux);
  expect.soft((await warnings()).stopped.chats).toEqual([personal]);
  expect((await api("DELETE", `/api/bots/${botId}`)).status).toBe(200);
  expect((await warnings()).stopped.chats).toEqual([]);
});

it("sends no computer notification at the stop with warnings off, and drops a stop note once the limit is raised", async () => {
  const claim = async (limitUsd: number, enabled: boolean, focused: boolean) => (await api("POST", "/api/spend/warnings", { limitUsd, enabled, thresholds: "standard", focused })).body;
  await limit(390);
  await preference(false);
  expect.soft(await claim(390, false, false)).toMatchObject({ computer: [], notices: [] });
  expect.soft(await claim(390, false, true)).toMatchObject({ computer: [], notices: [expect.objectContaining({ threshold: 100, stopped: true })] });
  await preference(true);
  await limit(380);
  expect.soft(await claim(380, true, false)).toMatchObject({ computer: [expect.objectContaining({ threshold: 100 })], notices: [] });
  await limit(1000);
  expect(await claim(1000, true, true)).toMatchObject({ computer: [], notices: [], stopped: null });
});

it("keeps one Flux account's pending warning and receipt away from the account that replaces it", async () => {
  const change = async (input: Record<string, unknown>) => {
    const { revision } = (await api("GET", "/api/flux-connection")).body;
    expect((await api("POST", "/api/flux-connection/mutate", { ...input, revision })).status).toBe(200);
  };
  const claim = async (focused: boolean) => (await api("POST", "/api/spend/warnings", { limitUsd: 100, enabled: true, thresholds: "standard", focused })).body;
  const crossed = (threshold: number, spentUsd: number) => expect.objectContaining({ kind: "flux", threshold, spentUsd });
  await limit(100);
  await readSpend(95, 2);
  // The sign-in happens in the browser, so Murage is behind it.
  const first = await claim(false);
  expect.soft(first).toMatchObject({ computer: [crossed(95, 95)], notices: [] });
  writeFileSync(join(fixture.info.dataDir, fixtureName), JSON.stringify({ spent: 5, offset: 2, account: "second" }));
  await change({ action: "replace", key: ["sk", "flux", "fixture", "second", "000000000"].join("-") });
  expect.soft(await claim(true)).toMatchObject({ computer: [], notices: [] });
  await readSpend(5, 2, "second");
  const second = await claim(true);
  expect.soft(second).toMatchObject({ computer: [], notices: [] });
  // The window tells the two accounts apart by this mark.
  expect.soft(second.fluxAccount).not.toBe(first.fluxAccount);
  await readSpend(80, 2, "second");
  expect.soft(await claim(true)).toMatchObject({ notices: [crossed(80, 80)] });
  await readSpend(95, 2, "second");
  expect.soft(await claim(false)).toMatchObject({ computer: [crossed(95, 95)], notices: [] });
  await change({ action: "disconnect" });
  expect(await claim(true)).toMatchObject({ computer: [], notices: [] });
}, 60_000);
