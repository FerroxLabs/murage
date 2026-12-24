// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H145 witnesses (a) and (b) on a booted server (MAIN ruling 2026-12-13). Real path: POST /api/bots/:id/messages through a Flux
// connection (preset flux) whose router lists only the free plan's two models (a stale list after an upgrade, or a free key).
// (a) paid: switching to Standard, Reasoning and a pin is accepted and each gets a real answer from the fake Flux.
// (b) free: Standard is accepted, Flux answers 402 premium_locked, the chat shows "That model isn't on your plan" once, the bot's
// sidebar line stays the owner's message (never the refusal), nothing is retried and the next message runs.
// Owner: this lane (cl-planpick3) owns the desktop side; the Flux router owns the 402 premium_locked answer.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { ROUTER_FIXTURE } from "./testing/h145-router-fixture.ts";

const LINE = "That model isn't on your plan";
let fixture: VerificationServer, headers: Record<string, string>, starter: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const busy = async (botId: string, threadId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.tasks?.find((entry: any) => entry.threadId === threadId)?.busy;
const sidebarLine = async (botId: string) => (await api("GET", "/api/bots?view=sidebar")).body.bots.find((bot: any) => bot.id === botId)?.sidebarLine;
const calls = (): string[] => { const file = join(fixture.info.dataDir, "h145-router-calls.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []; };
const setPaid = (paid: boolean) => writeFileSync(join(fixture.info.dataDir, "h145-plan.txt"), paid ? "paid" : "free");


async function botOn(name: string) {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: starter } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
const pick = (botId: string, model: string, connectionId = "h145-flux") => api("PATCH", `/api/bots/${botId}`, { modelSelection: { instanceId: "openaiCompat", model, connectionId } });
async function send(bot: any, text: string) {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(async () => (await messages(bot.threadId)).some(m => m.role === "bot" && ((m.kind === "text" && m.text) || m.tool?.ok === false)), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(bot.id, bot.threadId), { timeout: 15_000 }).toBe(false);
}

describe.skipIf(process.platform === "win32")("H145 Flux plan picks on a booted server", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: ROUTER_FIXTURE });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    starter = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 60_000);
  afterAll(async () => { await fixture?.close(); });

  it.each(["flux-standard", "flux-reasoning", "flux-pinned-claude-opus-5-5"])("(a) paid: %s is accepted and answers, though the list named only the free two", async (model) => {
    setPaid(true);
    const bot = await botOn(`H145 paid ${model}`);
    const picked = await pick(bot.id, model);
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    await send(bot, `hello ${model}`);
    const thread = await messages(bot.threadId);
    expect(thread.some(m => m.role === "bot" && m.kind === "text" && String(m.text).includes(`fixture reply ${model}`)), JSON.stringify(thread.map(m => m.text ?? m.tool?.name))).toBe(true);
    expect(thread.filter(m => m.tool?.ok === false)).toHaveLength(0);
  }, 90_000);

  // Opus Medium (r2): the shipped floor admits only shipped ids. An id Murage does not ship and the list does not name is
  // still refused, and the bot keeps the model it had.
  it.each(["flux-pinned-not-shipped", "flux-unknown-tier"])("a Flux id that is neither shipped nor listed is refused: %s", async (model) => {
    setPaid(true);
    const bot = await botOn(`H145 unshipped ${model}`);
    const refused = await pick(bot.id, model);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    const kept = (await api("GET", "/api/bots?messages=0")).body.bots.find((row: any) => row.id === bot.id);
    expect(kept.modelSelection).toMatchObject({ instanceId: "verification", model: starter });
  }, 60_000);

  it("H145 round 4: a free legacy Flux connection succeeds on Fast", async () => {
    setPaid(false);
    const bot = await botOn("Free legacy Flux");
    expect((await pick(bot.id, "flux-fast", "legacy-flux")).status).toBe(200);
    const before = calls().length;
    await send(bot, "Use Fast");
    expect((await messages(bot.threadId)).filter(m => m.tool?.ok === false)).toEqual([]);
    expect((await sidebarLine(bot.id))?.text).toBe("fixture reply flux-fast");
    expect(calls().slice(before).map(line => JSON.parse(line)).filter(call => call.stream !== false).map(call => call.model)).toEqual(["flux-fast"]); // streamed turn calls: earlier bots' background learning calls are not this turn
  }, 90_000);

  it("H145 F5: production reflection resumes Standard on the same connection after a successful Standard reply with a partial catalog", async () => {
    setPaid(false);
    const bot = await botOn("Reflection recovery");
    expect((await pick(bot.id, "flux-standard")).status).toBe(200);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { continuity: true, continuityOptions: { reflect: true } })).status).toBe(200);
    const reflect = async (seed = false) => {
      const response = once(fixture.child, "message");
      fixture.child.send({ kind: "h145-reflect", botId: bot.id, threadId: bot.threadId, seed });
      const [receipt] = await response;
      expect(receipt.error).toBeUndefined();
      return receipt;
    };
    const refused = await reflect(true);
    expect(refused.refusal).toMatchObject({ reason: "plan:planLocked" });
    const reflectionCalls = () => calls().map(line => JSON.parse(line)).filter(call => call.stream === false && call.model === "flux-standard").map(({ model, stream }) => ({ model, stream })); // held model only: the Fast bots' background learning calls are not this reflection
    const before = reflectionCalls().length;
    setPaid(true);
    await reflect();
    expect(reflectionCalls()).toHaveLength(before);
    const fast = await botOn("Fast works");
    expect((await pick(fast.id, "flux-fast")).status).toBe(200);
    await send(fast, "Same account, different model");
    expect((await sidebarLine(fast.id))?.text).toBe("fixture reply flux-fast");
    const other = await botOn("Other connection works");
    expect((await pick(other.id, "flux-standard", "legacy-flux")).status).toBe(200);
    await send(other, "Same model, different connection");
    expect((await sidebarLine(other.id))?.text).toBe("fixture reply flux-standard");
    await reflect();
    expect(reflectionCalls()).toHaveLength(before);
    const speaker = await botOn("Standard succeeds");
    expect((await pick(speaker.id, "flux-standard")).status).toBe(200);
    await send(speaker, "Same Flux account and model");
    expect((await sidebarLine(speaker.id))?.text).toBe("fixture reply flux-standard");
    const refreshed = await api("POST", "/api/provider-connections/h145-flux/refresh");
    expect(refreshed.status).toBe(200);
    const catalog = (await api("GET", "/api/provider-connections")).body.connections.find((c: any) => c.id === "h145-flux").catalog;
    expect(catalog.models.map((row: any) => row.id)).toEqual(["flux-auto", "flux-fast"]);
    const restored = await reflect();
    expect(restored.lastFingerprint).toBe(refused.lastFingerprint);
    expect(reflectionCalls().slice(before)).toEqual([{ model: "flux-standard", stream: false }]);
    expect(restored.support).toMatchObject({ status: "ok" });
  }, 120_000);

  it("H145 round 4: legacy Flux refuses a saved Standard pick after downgrade", async () => {
    setPaid(true);
    const bot = await botOn("Saved legacy Flux");
    expect((await pick(bot.id, "flux-standard", "legacy-flux")).status).toBe(200);
    await send(bot, "Use Standard while paid");
    expect((await sidebarLine(bot.id))?.text).toBe("fixture reply flux-standard");

    setPaid(false);
    const before = calls().length;
    const ownerLine = "Keep this request on the saved model";
    await send(bot, ownerLine);
    const rows = (await messages(bot.threadId)).filter(m => m.tool?.ok === false);
    expect(rows.map(m => m.tool.name)).toEqual([`error: ${LINE}`]);
    expect(rows[0].tool).toMatchObject({ busy: { reason: "planLocked" } });
    expect(rows[0].tool.errorDetails).toBeUndefined();
    expect(rows[0].tool.providerError).toBeUndefined();
    expect((await sidebarLine(bot.id))?.text).toBe(ownerLine);
    // One call for the refused message: nothing retried it, streamed or not. A background non-streamed learning call on a free
    // model (an earlier case's bot) may land in this window; it is not a retry (same scoping as case (b) below, 4696b2464b).
    const after = calls().slice(before).map(line => JSON.parse(line) as { model: string; stream?: boolean });
    expect(after.filter(call => call.model === "flux-standard"), JSON.stringify(after)).toHaveLength(1);
    expect(after.filter(call => call.stream !== false).map(call => call.model), JSON.stringify(after)).toEqual(["flux-standard"]);
  }, 90_000);

  it("(b) free: Standard says the one plain line, never the sidebar line, no retry, and the next message runs", async () => {
    setPaid(false);
    const bot = await botOn("H145 free");
    const picked = await pick(bot.id, "flux-standard");
    expect(picked.status, JSON.stringify(picked.body)).toBe(200);
    const before = calls().length;
    await send(bot, "please use standard");
    const errors = (await messages(bot.threadId)).filter(m => m.tool?.ok === false);
    expect(errors.map(m => m.tool.name)).toEqual([`error: ${LINE}`]);
    expect(errors[0].tool.providerError).toBeUndefined();
    expect(errors[0].tool.errorDetails).toBeUndefined();
    await expect.poll(async () => (await messages(bot.threadId)).find(m => m.tool?.ok === false)?.tool?.busy?.reason, { timeout: 10_000 }).toBe("planLocked");
    // one call to Flux for the refused message: nothing retried it, streamed or not. A background non-streamed learning call on a
    // free model (an earlier case's bot) may land in this window; it is not a retry and is not counted as one.
    const after = calls().slice(before).map(line => JSON.parse(line) as { model: string; stream?: boolean });
    expect(after.filter(call => call.model === "flux-standard"), JSON.stringify(after)).toHaveLength(1);
    expect(after.filter(call => call.stream !== false).map(call => call.model), JSON.stringify(after)).toEqual(["flux-standard"]);
    // the sidebar line is the owner's message, never the refusal (H145 ADD)
    const line = await sidebarLine(bot.id);
    expect(line?.text).toBe("please use standard");
    expect(JSON.stringify(line ?? {})).not.toContain("plan");
    // the chat is free: Fast answers the next message, and the line moves to its reply
    expect((await pick(bot.id, "flux-fast")).status).toBe(200);
    await send(bot, "now fast");
    await expect.poll(async () => (await messages(bot.threadId)).some(m => m.kind === "text" && String(m.text).includes("fixture reply flux-fast")), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await sidebarLine(bot.id))?.text, { timeout: 10_000 }).toBe("fixture reply flux-fast");
    const restored = await botOn("H145 restored");
    expect((await pick(restored.id, "flux-standard")).status).toBe(200);
    await send(restored, "before re-upgrade");
    expect((await messages(restored.threadId)).filter(m => m.tool?.ok === false).map(m => m.tool.name)).toEqual([`error: ${LINE}`]);
    setPaid(true);
    await send(restored, "same selection after re-upgrade");
    await expect.poll(async () => (await sidebarLine(restored.id))?.text, { timeout: 10_000 }).toBe("fixture reply flux-standard");
  }, 120_000);
});
