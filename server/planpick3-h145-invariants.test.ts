// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H145 REDESIGN 4 I1 on a booted server (arbiter verdict arb-planpick4, MAIN YES 12-14). A reflection plan-lock hold carries the refused
// route (Flux connection, key revision, model). Only a success on that same route that started after the refusal releases it, whatever
// the turn kind, and that success survives a restart. The router lists only Auto and Fast throughout (a partial catalog), so the
// catalog never releases a hold here: every release below is the success record.
// Owners: this side (desktop hold and success record) is cl-planpick4; the 402 premium_locked answer is the Flux router's.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { ROUTER_FIXTURE } from "./testing/h145-router-fixture.ts";

let fixture: VerificationServer, headers: Record<string, string>, starter: string;
const connect = async () => {
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages as any[];
const busy = async (botId: string, threadId: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.tasks?.find((entry: any) => entry.threadId === threadId)?.busy;
const calls = (): Array<{ model: string; stream?: boolean; pass?: string }> => {
  const file = join(fixture.info.dataDir, "h145-router-calls.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
// the reflection calls of the test's own reflect passes, each named by its asked bot: other bots' background learning calls (no pass) land
// on the same router at any time and are not counted (as planpick3-h145-api.test.ts scopes its counts)
const reflections = () => calls().filter(call => call.stream === false && call.pass !== undefined).map(({ model, stream }) => ({ model, stream }));
const setPaid = (paid: boolean) => writeFileSync(join(fixture.info.dataDir, "h145-plan.txt"), paid ? "paid" : "free");

async function botOn(name: string, model: string, connectionId = "h145-flux") {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: starter } })).body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "openaiCompat", model, connectionId } })).status).toBe(200);
  return bot as { id: string; threadId: string };
}
async function send(bot: { id: string; threadId: string }, text: string) {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  await expect.poll(async () => (await messages(bot.threadId)).some(m => m.role === "bot" && ((m.kind === "text" && m.text) || m.tool?.ok === false)), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => busy(bot.id, bot.threadId), { timeout: 15_000 }).toBe(false);
  expect((await messages(bot.threadId)).filter(m => m.tool?.ok === false)).toEqual([]);
}
// Continuity is switched on once per bot, before its thread is seeded (switching it again would start a new window). One idle pass
// works on whichever Continuity bot has something to do; the receipt is the asked bot's own reflect state.
const continuityOn = new Set<string>();
async function reflect(bot: { id: string; threadId: string }, seed = false, background = false) {
  if (!continuityOn.has(bot.id)) {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { continuity: true, continuityOptions: { reflect: true } })).status).toBe(200);
    continuityOn.add(bot.id);
  }
  const response = once(fixture.child, "message");
  fixture.child.send({ kind: "h145-reflect", botId: bot.id, threadId: bot.threadId, seed, background });
  const [receipt] = await response;
  expect(receipt.error).toBeUndefined();
  return receipt as { outcome?: { status: string; reason?: string; botId?: string }; lastFingerprint: string; refusal?: { reason: string }; support?: { status: string; reason: string; planScope?: string } };
}
const SCOPE = JSON.stringify(["h145-flux", "r1", "flux-standard"]);
const accessRecord = () => { const file = join(fixture.info.dataDir, "flux-model-access.json"); return existsSync(file) ? readFileSync(file, "utf8") : "none"; };

describe.skipIf(process.platform === "win32")("H145 I1 plan-lock hold identity on a booted server", () => {
  let held: { id: string; threadId: string }, late: { id: string; threadId: string }, heldScope: string | undefined;
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: ROUTER_FIXTURE });
    await connect();
    starter = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    setPaid(false);
    held = await botOn("I1 held Standard", "flux-standard");
    const refused = await reflect(held, true);
    expect(refused.refusal).toMatchObject({ reason: "plan:planLocked" });
    heldScope = refused.support?.planScope;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  it("the hold names the refused route: the Flux connection, its key revision and the model", () => {
    expect(heldScope).toBe(SCOPE);
  });

  it("rows 1 and 4: the refused bot's task moves to Fast and Fast succeeds on the same connection: the Standard hold stays", async () => {
    const before = reflections().length;
    const mover = await botOn("I1 moved to Fast", "flux-standard");
    expect((await reflect(mover, true)).support).toMatchObject({ status: "unsupported", reason: "plan" });
    expect((await api("PATCH", `/api/bots/${mover.id}`, { modelSelection: { instanceId: "openaiCompat", model: "flux-fast", connectionId: "h145-flux" } })).status).toBe(200);
    await send(mover, "Fast on the same account");
    expect((await reflect(held)).support).toMatchObject({ status: "unsupported", reason: "plan" });
    expect(reflections().slice(before).filter(call => call.model === "flux-standard")).toHaveLength(1);
  }, 120_000);

  it("row 3: Standard succeeds on another connection: the hold stays", async () => {
    setPaid(true);
    const before = reflections().length;
    await send(await botOn("I1 legacy Standard", "flux-standard", "legacy-flux"), "Standard on another connection");
    // another bot's background Standard call lands while the held bot's pass runs: not this pass's call
    expect((await reflect(held, false, true)).support).toMatchObject({ status: "unsupported", reason: "plan" });
    expect(reflections()).toHaveLength(before);
  }, 120_000);

  it("rows 2, 5 and 8: Standard succeeds on the same connection with a partial catalog, then a restart: released after boot", async () => {
    await send(await botOn("I1 Standard speaker", "flux-standard"), "Standard on the same account");
    const catalog = (await api("GET", "/api/provider-connections")).body.connections.find((c: any) => c.id === "h145-flux").catalog;
    expect(catalog.models.map((row: any) => row.id)).toEqual(["flux-auto", "flux-fast"]);
    // the success is on disk before the restart (flux-model-access.ts), keyed by the held route
    const record = join(fixture.info.dataDir, "flux-model-access.json");
    await expect.poll(() => existsSync(record) ? (JSON.parse(readFileSync(record, "utf8")) as Array<[string, number]>).map(([scope]) => scope) : [], { timeout: 10_000 }).toContain(SCOPE);
    await fixture.restart();
    await connect();
    const before = reflections().length;
    const restored = await reflect(held);
    expect(reflections().slice(before), JSON.stringify({ restored, record: accessRecord() })).toEqual([{ model: "flux-standard", stream: false }]);
    expect(restored.support).toMatchObject({ status: "ok" });
  }, 180_000);

  it("row 10: a success dispatched before the refusal keeps the later hold", async () => {
    setPaid(false);
    late = await botOn("I1 refused after the success", "flux-standard");
    expect((await reflect(late, true)).support).toMatchObject({ status: "unsupported", reason: "plan" });
    setPaid(true);
    const before = reflections().length;
    expect((await reflect(late)).support).toMatchObject({ status: "unsupported", reason: "plan" });
    expect(reflections()).toHaveLength(before);
  }, 120_000);

  it("row 7: another bot's background reflection succeeds on the same route: released", async () => {
    const other = await botOn("I1 other reflection", "flux-standard");
    // a pass whose thread read moved under a concurrent write (a background learning call's) ends uncertain and its run waits for the
    // next idle pass (pip-reflect.ts noteReadMove); that next pass is taken, never more than the three, and any other outcome is final
    let otherPass = await reflect(other, true);
    for (let pass = 1; pass < 3 && otherPass.outcome?.status === "uncertain" && otherPass.outcome.reason === "read-moved"; pass++) otherPass = await reflect(other);
    expect(otherPass.support, JSON.stringify(otherPass)).toMatchObject({ status: "ok" });
    const before = reflections().length;
    const released = await reflect(late, false, true);
    expect(released.support, JSON.stringify({ released, record: accessRecord() })).toMatchObject({ status: "ok" });
    expect(reflections().slice(before)).toEqual([{ model: "flux-standard", stream: false }]);
  }, 120_000);

  it("row 6: after a restart, a room turn succeeds on Standard on the same connection: released", async () => {
    setPaid(false);
    const roomHeld = await botOn("I1 held before the room", "flux-standard");
    expect((await reflect(roomHeld, true)).support).toMatchObject({ status: "unsupported", reason: "plan" });
    setPaid(true);
    await fixture.restart();
    await connect();
    expect((await reflect(roomHeld)).support).toMatchObject({ status: "unsupported", reason: "plan" });
    const member = await botOn("I1 room speaker", "flux-standard");
    const room = (await api("POST", "/api/groups", { name: "I1 room", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } })).body.group;
    const streamed = () => calls().filter(call => call.stream !== false && call.model === "flux-standard").length;
    const before = streamed();
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "Standard in the room" })).status).toBeLessThan(300);
    await expect.poll(streamed, { timeout: 30_000 }).toBeGreaterThan(before);
    await expect.poll(async () => (await reflect(roomHeld)).support?.status, { timeout: 30_000, interval: 1_000 }).toBe("ok");
  }, 180_000);

  // MAIN-RULING 2026-12-17T11:12:14Z (2): flux-model-access.json is excluded from backup (data-dir-inventory.ts), so a restored home boots
  // with no record. An absent record never releases a hold by itself: the hold waits for fresh proof on its own route. The plan stays
  // free from the restore on, so no new success can land; with the partial catalog, only the record could release it.
  it("restore: a hold whose releasing success is not restored stays held after boot", async () => {
    setPaid(false);
    const restoredHeld = await botOn("I1 held across a restore", "flux-standard");
    expect((await reflect(restoredHeld, true)).support).toMatchObject({ status: "unsupported", reason: "plan" });
    setPaid(true);
    await send(await botOn("I1 speaker before the restore", "flux-standard"), "Standard before the restore");
    const record = join(fixture.info.dataDir, "flux-model-access.json");
    await expect.poll(() => existsSync(record) ? (JSON.parse(readFileSync(record, "utf8")) as Array<[string, number]>).map(([scope]) => scope) : [], { timeout: 10_000 }).toContain(SCOPE);
    setPaid(false);
    rmSync(record);
    await fixture.restart();
    await connect();
    expect(accessRecord()).toBe("none");
    const before = reflections().length;
    expect((await reflect(restoredHeld)).support).toMatchObject({ status: "unsupported", reason: "plan" });
    expect(reflections().slice(before), JSON.stringify({ record: accessRecord() })).toEqual([]);
  }, 180_000);
});
