// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GH02 (murage#33) on the real path. Owners: the chat row + this witness = q1026-fix-ui1; rows = MAIN (MAIN-RULING :23719, the
// existing words "Waiting for you"). A direct-chat turn on a booted server asks for permission (an Ask bot, the engine's permission
// prompt tool); the server marks the bot waiting on the owner. The real ChatView, mounted on the bot as the server reads it back, says
// "Waiting for you" in its turn row, and stops saying it once the card is answered through the real respond route.
import { act, createElement as h } from "react";
import { existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { initialState, type AppState, type Bot } from "../state/store";

const fixture = vi.hoisted(() => ({ state: {} as AppState, dispatch: () => {}, refreshInstances: async () => {}, api: async () => ({}) }));
// The store is the transport only: the bot the chat renders is the server's own read (below), never a hand-made activity.
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: fixture.refreshInstances }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
// Surfaces with no part in the turn row.
vi.mock("./Composer", () => ({ Composer: () => null }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {}, ready: true }) }));
vi.mock("./CallControls", () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
const { ChatView } = await import("./ChatView");

const gate = join(tmpdir(), `gh02-hold-${process.pid}`); // a turn whose prompt says gh02-working waits until this file exists
let server: VerificationServer, headers: Record<string, string> = {}, restore: () => void;
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${server.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
async function setup(method: string, path: string, body?: unknown) {
  const answer = await call(method, path, body);
  if (answer.status >= 300) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
}
/** The bot and its open thread as the server reports them to the app. */
async function served(botId: string): Promise<Bot> {
  const bot = (await setup("GET", "/api/bots?messages=0")).bots.find((entry: Bot) => entry.id === botId) as Bot;
  return { ...bot, messages: (await setup("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).messages };
}
// 1.0.28: a turn that ran a step says it on its steps line; one that ran none yet keeps the working row
const row = (container: HTMLElement) => [...container.querySelectorAll('.turn-presence, [data-testid="steps"]')].map((node) => node.textContent).join(" ");

beforeAll(async () => {
  restore = installDOMHarness();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  server = await launchVerificationServer(process.env, undefined, { env: { FAKE_CLAUDE_PERM_INPUT: JSON.stringify({ command: "touch ./gh02-fixture" }), FAKE_CLAUDE_HOLD_MARKER: "gh02-working", FAKE_CLAUDE_HOLD_GATE: gate } as Record<string, string> });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await setup("GET", "/api/desktop-secret")).secret };
}, 120_000);
afterAll(async () => { if (!existsSync(gate)) writeFileSync(gate, ""); cleanup(); restore?.(); vi.unstubAllGlobals(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); await server?.stop(); });

it("GH02 a direct chat held on an approval card says Waiting for you, and stops once the card is answered", async () => {
  const made = (await setup("POST", "/api/bots", { name: "Nova", modelSelection: { instanceId: "verification", model: "claude-sonnet-5" } })).bot as Bot;
  await setup("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false, autoApprove: false, autoReview: "off" });
  expect((await call("POST", `/api/bots/${made.id}/messages`, { threadId: made.threadId, text: "__fixture_permission_tool__ gh02" })).status).toBe(202);
  await expect.poll(async () => (await served(made.id)).activity, { timeout: 30_000 }).toBe("waiting-on-you");
  const held = await served(made.id);
  const card = (held.messages as any[]).find(message => message.card?.requestHandle && !message.card.answered);
  if (!card) throw new Error("setup: no open approval card in the chat");
  fixture.state = { ...initialState, bots: [held], instances: [] };
  const chat = mount(h(ChatView, { bot: held }));
  await settle();
  await expect.poll(async () => { await settle(); return row(chat.container); }, { message: "the held chat says it waits on the owner", timeout: 10_000 }).toContain("Waiting for you");

  expect((await call("POST", `/api/threads/${held.threadId}/respond`, { requestHandle: card.card.requestHandle, action: "allow" })).status).toBeLessThan(300);
  await expect.poll(async () => (await served(made.id)).activity, { timeout: 30_000 }).not.toBe("waiting-on-you");
  const answered = await served(made.id);
  fixture.state = { ...initialState, bots: [answered], instances: [] };
  await act(async () => { chat.rerender(h(ChatView, { bot: answered })); });
  await settle();
  expect(row(chat.container), "answered: the same chat no longer says it waits").not.toContain("Waiting for you");
}, 120_000);

it("GH02 guard: a working turn that holds no card does not say Waiting for you", async () => {
  const made = (await setup("POST", "/api/bots", { name: "Orion", modelSelection: { instanceId: "verification", model: "claude-sonnet-5" } })).bot as Bot;
  await setup("PATCH", `/api/bots/${made.id}`, { computer: "off", browser: false, composio: false, autoApprove: false, autoReview: "off" });
  expect((await call("POST", `/api/bots/${made.id}/messages`, { threadId: made.threadId, text: "gh02-working" })).status).toBe(202);
  await expect.poll(async () => { const bot = await served(made.id); return `${bot.busy} ${bot.activity}`; }, { timeout: 30_000 }).toBe("true working");
  const working = await served(made.id);
  fixture.state = { ...initialState, bots: [working], instances: [] };
  const chat = mount(h(ChatView, { bot: working }));
  await settle();
  expect(chat.container.querySelector(".turn-presence"), "setup: the working turn shows its row").not.toBeNull();
  expect(row(chat.container), "a working turn is not waiting on the owner").not.toContain("Waiting for you");
  writeFileSync(gate, "");
}, 120_000);
