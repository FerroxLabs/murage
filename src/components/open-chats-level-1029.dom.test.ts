// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "@/testing/dom-harness";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { OpenConversationPermissions } from "./BotPermissionDefault";

let server: VerificationServer, restore: () => void, secret: string;
const flushBotPatches = async () => {};
vi.mock("@/state/store", async load => ({
  ...await load<object>(), useStoreActions: () => ({ flushBotPatches }),
  api: (path: string, options: RequestInit) => request(path, options),
}));
async function request(path: string, options?: RequestInit) {
  const res = await fetch(server.info.url + path, { ...options, headers: {
    "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret,
  } });
  if (!res.ok) throw new Error(path + " " + res.status);
  return res.json();
}
beforeAll(async () => {
  restore = installDOMHarness();
  server = await launchVerificationServer(process.env);
  secret = (await (await fetch(server.info.url + "/api/desktop-secret")).json()).secret;
}, 120_000);
afterAll(async () => { cleanup(); restore(); await server?.close(); });

it("Apply to my open chats saves Auto for the previewed Ask chat and reports the level", async () => {
  await request("/api/config", { method: "PATCH", body: JSON.stringify({ newBots: { permissionLevel: "ask" } }) });
  const { bot } = await request("/api/bots", { method: "POST", body: JSON.stringify({ name: "Notes" }) });
  const path = "/api/bots/" + bot.id;
  await request(path, { method: "PATCH", body: JSON.stringify({ settingsScope: "defaults", autoApprove: true, acknowledgeLocalAuto: true }) });
  const chat = async () => (await request(path + "?messages=0")).bot.tasks.find((task: any) => task.threadId === bot.threadId);
  expect((await chat()).autoApprove).not.toBe(true);
  const { container } = mount(createElement(OpenConversationPermissions, { botId: bot.id, mode: "auto", acknowledged: true, onConfirmLevel: vi.fn() }));
  const settle = async (ready: () => boolean) => {
    for (let i = 0; i < 100 && !ready(); i++) await act(async () => { await new Promise(done => setTimeout(done, 20)); });
  };
  await settle(() => !!container.querySelector("button"));
  const button = container.querySelector("button")!;
  expect(button.textContent).toBe("Apply to my open chats");
  await act(async () => button.click());
  await settle(() => !!container.querySelector('[role="status"],[role="dialog"]'));
  expect({ saved: (await chat()).autoApprove, shown: container.querySelector('[role="status"]')?.textContent })
    .toEqual({ saved: true, shown: expect.stringContaining("Auto") });
}, 30_000);
