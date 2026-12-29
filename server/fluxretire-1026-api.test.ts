// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN-RULING r245 on a booted server, POST /api/bots/:id/messages through a Flux connection. A pin with no successor runs until Flux
// ends it; then Flux's 410 (X-Flux-Error: model_retired) is one plain line, sent once, and the bot can be changed.
// 1.0.28: nobody's ended pin is replaced for them. The refusal, drawn by the real chat, names the successor and says the price may differ;
// the owner picks it. The same in a room, and for a file dropped on a project's Memory.
// @vitest-environment jsdom
import { createElement } from "react";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { ROUTER_FIXTURE } from "./testing/h145-router-fixture.ts";

// The store is the transport only: the chat drawn below is the server's own rows.
const drawn = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: () => {} }));
vi.mock("@/state/store", async original => ({
  ...await original<Record<string, unknown>>(),
  useStore: () => ({ state: drawn.state, dispatch: drawn.dispatch, refreshInstances: async () => {} }),
  useStoreActions: () => ({ dispatch: drawn.dispatch }),
  useStoreSelector: (select: (state: unknown) => unknown) => select(drawn.state),
  useStoreSnapshot: () => () => drawn.state,
  api: async () => ({ connections: [], outcomes: [], items: [] }),
}));
vi.mock("../src/components/Composer", () => ({ Composer: () => null }));
vi.mock("../src/components/DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {}, ready: true }) }));
vi.mock("../src/components/CallControls", () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("../src/components/ChatHeader", () => ({ ChatHeader: () => null }));
/** The refusal cards of this chat, or the room's failed rows, as the app draws them from what the server serves. */
async function refusalsDrawn(bot: any, room?: any): Promise<string[]> {
  const load = (file: string) => import(/* @vite-ignore */ resolve(file)) as Promise<any>;
  const { installDOMHarness, mount, settle } = await load("src/testing/dom-harness.ts");
  const { initialState } = await load("src/state/store.tsx");
  const page = globalThis as any;
  const restore = installDOMHarness();
  page.HTMLElement.prototype.scrollTo = () => {};
  page.window.matchMedia = (media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  for (const name of ["ResizeObserver", "IntersectionObserver"]) vi.stubGlobal(name, class { observe() {} unobserve() {} disconnect() {} });
  try {
    const served = { ...await botRow(bot.id), messages: await messages(bot.threadId) };
    drawn.state = { ...initialState, bots: [served], instances: [] };
    if (room) {
      const { RoomErrorRow } = await load("src/components/GroupView.tsx");
      const failed = (await messages(room.threadId)).filter(m => m.tool?.ok === false);
      const app = mount(failed.map(message => createElement(RoomErrorRow, { key: message.id, message, member: served, roomThreadId: room.threadId })));
      await settle();
      return [app.container.textContent];
    }
    const { ChatView } = await load("src/components/ChatView.tsx");
    const app = mount(createElement(ChatView, { bot: served }));
    await settle();
    return [...app.container.querySelectorAll("[data-gateway-busy]")].map((card: any) => card.querySelector("h3").textContent);
  } finally { restore(); vi.unstubAllGlobals(); delete page.HTMLElement.prototype.scrollTo; }
}

// devstral-medium is the one ended pin with no successor
const OLD = "flux-pinned-devstral-medium";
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
    expect(await refusalsDrawn(bot)).toEqual([LINE]);
    expect(calls(OLD).slice(before)).toHaveLength(1);
    expect((await botRow(bot.id)).modelSelection).toMatchObject({ connectionId, model: OLD });

    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "openaiCompat", model: "flux-pinned-kimi-k3-1", connectionId } })).status).toBe(200);
    await send(bot, "on the new one");
    expect((await messages(bot.threadId)).some(m => m.kind === "text" && String(m.text).includes("fixture reply flux-pinned-kimi-k3-1"))).toBe(true);
  }, 120_000);

  // every ended pin with a named successor, as a person reads both names
  const NAMED: Array<[string, string, string, string]> = [
    ["flux-pinned-qwen3-coder-plus", "Qwen3 Coder Plus", "flux-pinned-qwen3-7-plus", "Qwen3.7 Plus"],
    ["flux-pinned-qwen-3-coder-cerebras", "Qwen 3 Coder Cerebras", "flux-pinned-qwen3-7-plus", "Qwen3.7 Plus"],
    ["flux-pinned-qwen3-max", "Qwen3 Max", "flux-pinned-qwen4-max", "Qwen4 Max"],
    ["flux-pinned-kimi-k2-6", "Kimi K2.6", "flux-pinned-kimi-k3-1", "Kimi K3.1"],
    ["flux-pinned-codestral", "Codestral", "flux-pinned-mistral-small", "Mistral Small"],
  ];
  const [ENDED, ENDED_NAME, NEXT, NEXT_NAME] = NAMED[0]!;
  const said = (old: string, next: string, who = "this bot") => `Flux no longer offers ${old}. Pick ${next} or another model for ${who}; the price may differ.`;
  const saved = async (name: string, model: string, connectionId = "h145-flux") => {
    const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "openaiCompat", model, connectionId } })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return bot;
  };
  const endNow = (model: string) => writeFileSync(join(fixture.info.dataDir, "h145-ended.txt"), model);

  it.each(NAMED)("%s: never switched by itself; the card names the successor and the price, and picking it works", async (old, oldName, next, nextName) => {
    endNow("");
    const connectionId = old === ENDED ? "legacy-flux" : "h145-flux";
    const bot = await saved(`Owner picks ${oldName}`, old, connectionId);
    await send(bot, "before it ends");
    expect((await messages(bot.threadId)).map(m => m.text).filter(text => /fixture reply|no longer offers/.test(String(text)))).toEqual([`fixture reply ${old}`]);
    endNow(old);
    const before = calls(next).length;
    // sending again changes nothing, so the third card says the same as the first
    for (const text of ["after it ends", "again", "and again"]) await send(bot, text);
    const line = `${said(oldName, nextName)} Your message is kept.`;
    await expect.poll(async () => (await messages(bot.threadId)).filter(m => m.tool?.busy).length, { timeout: 10_000 }).toBe(3);
    expect(await refusalsDrawn(bot)).toEqual([line, line, line]);
    expect(calls(next)).toHaveLength(before);
    expect((await botRow(bot.id)).modelSelection).toMatchObject({ connectionId, model: old });
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "openaiCompat", model: next, connectionId } })).status).toBe(200);
    await send(bot, "on the new one");
    expect((await messages(bot.threadId)).some(m => m.kind === "text" && String(m.text).includes(`fixture reply ${next}`))).toBe(true);
  }, 120_000);

  it("a room member on an ended pin is not switched either; the room's row names the successor and the price", async () => {
    endNow(ENDED);
    const first = await saved("RoomOld", ENDED), other = await saved("RoomOther", NEXT);
    const created = await api("POST", "/api/groups", { name: "Ended pin room", memberIds: [first.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: first.id } } });
    const room = created.body.group;
    expect(room, JSON.stringify(created.body)).toBeDefined();
    const before = calls(NEXT).length;
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "hello room" })).status).toBe(202);
    await expect.poll(async () => (await messages(room.threadId)).some(m => (m.kind === "text" && String(m.text).includes("fixture reply")) || m.tool?.ok === false), { timeout: 30_000 }).toBe(true);
    const [row] = await refusalsDrawn(first, room);
    expect(row).toContain(`${said(ENDED_NAME, NEXT_NAME)} Your message is kept.`);
    expect(calls(NEXT)).toHaveLength(before);
    expect((await botRow(first.id)).modelSelection).toMatchObject({ model: ENDED });
  }, 120_000);

  it("a file dropped on a project's Memory: the answer says the model has ended, nothing goes to the successor and the file stays", async () => {
    endNow(ENDED);
    const reader = await saved("Reader", ENDED);
    const made = await api("POST", "/api/projects", { clientId: "fixture-ended-pin", purpose: "Fixture project", mode: "bots", members: [reader.id], leadBotId: null });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    const file = join(fixture.info.dataDir, "notes.txt"), text = "The stand opens at 9.";
    writeFileSync(file, text);
    const before = { ended: calls(ENDED).length, next: calls(NEXT).length };
    let answer = { status: 0, body: null as any };
    // the project's memory room is made just after the project
    await expect.poll(async () => (answer = await api("POST", `/api/groups/${made.body.group.id}/project/memory-drop`, { path: file })).status, { timeout: 30_000 }).toBe(200);
    expect(answer.body).toEqual({ kept: 0, line: `${said(ENDED_NAME, NEXT_NAME, "Reader")} Nothing was remembered from notes.txt. Your file is unchanged; drop it again after that.` });
    expect({ ended: calls(ENDED).length - before.ended, next: calls(NEXT).length - before.next }).toEqual({ ended: 1, next: 0 });
    expect(readFileSync(file, "utf8")).toBe(text);
    expect((await botRow(reader.id)).modelSelection).toMatchObject({ model: ENDED });
    // the same file, once the owner has picked the successor, is read by it
    expect((await api("PATCH", `/api/bots/${reader.id}`, { modelSelection: { instanceId: "openaiCompat", model: NEXT, connectionId: "h145-flux" } })).status).toBe(200);
    expect((await api("POST", `/api/groups/${made.body.group.id}/project/memory-drop`, { path: file })).body).toMatchObject({ kept: 1, items: [`fixture reply ${NEXT}`] });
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
