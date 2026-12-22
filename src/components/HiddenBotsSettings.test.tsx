// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 E05: Settings > Bots lists every bot hidden from the sidebar with Unhide and Delete, so a hidden bot can always be deleted.
// Driven through the shipped page (settings/page-registry.tsx "rules" -> BotDefaultsPage), not the card alone.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ api: [] as Array<[string, RequestInit | undefined]>, dispatch: [] as Array<Record<string, unknown>>, bots: [] as unknown[] }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({ state: { bots: calls.bots, groups: [] }, dispatch: (action: Record<string, unknown>) => { calls.dispatch.push(action); } }),
  api: async (path: string, init?: RequestInit) => {
    calls.api.push([path, init]);
    return path.startsWith("/api/bots/") ? { bot: { id: path.split("/")[3], sidebarHidden: false } } : {};
  },
}));
vi.mock("@/state/answer-tag", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/state/answer-tag")>()), fromAnswer: () => ({ source: "http", sentAt: 0, expired: false }) }));
// The page's other cards read their own settings; they are not what this file checks.
vi.mock("./StarterProfiles", () => ({ StarterProfiles: () => null }));
vi.mock("./HouseRulesSettings", () => ({ HouseRulesSettings: () => null }));
vi.mock("./ProjectAutonomySetting", () => ({ ProjectAutonomySetting: () => null }));
vi.mock("./RoomTurnTimeoutSettings", () => ({ RoomTurnTimeoutSettings: () => null }));
vi.mock("./RoomRoutingSettings", () => ({ RoomRoutingSettings: () => null, ROOM_ROUTING_COPY: { title: "Routing", subtitle: "" } }));
vi.mock("./settings/rows/BotRows", () => ({ ToolCallsRow: () => null }));

import { SETTINGS_V10_PAGE_LOADERS } from "./settings/page-registry";

let root: Root, container: HTMLDivElement;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const render = async () => {
  const { default: Page } = await SETTINGS_V10_PAGE_LOADERS.rules();
  await act(async () => { root.render(<Page page="rules" mode="advanced" desktop cloud={false} anchor={null} />); });
};
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  calls.api.length = 0; calls.dispatch.length = 0;
  calls.bots = [
    { id: "bot-shown", name: "Shown Bot", sidebarHidden: false },
    { id: "bot-test", name: "canary-fixture-01", sidebarHidden: true },
    { id: "bot-archived", name: "Archived Bot", hidden: true, sidebarHidden: true },
  ];
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe("E05: Settings > Bots lists hidden bots", () => {
  it("lists each sidebar-hidden bot (not shown or archived ones) with Unhide and Delete", async () => {
    await render();
    const rows = [...container.querySelectorAll("[data-hidden-bot]")].map((row) => row.getAttribute("data-hidden-bot"));
    expect(rows).toEqual(["bot-test"]);
    expect(button("Unhide canary-fixture-01")).not.toBeNull();
    expect(button("Delete canary-fixture-01")).not.toBeNull();
  });

  it("Unhide sends PATCH sidebarHidden:false for that bot and applies the answer", async () => {
    await render();
    expect(button("Unhide canary-fixture-01")).not.toBeNull();
    await act(async () => { button("Unhide canary-fixture-01")!.click(); });
    expect(calls.api).toContainEqual(["/api/bots/bot-test", { method: "PATCH", body: JSON.stringify({ sidebarHidden: false }) }]);
    expect(calls.dispatch).toContainEqual(expect.objectContaining({ type: "botPatched", bot: expect.objectContaining({ id: "bot-test" }) }));
  });

  it("Delete asks for the typed name, then deletes exactly that bot through the store's bot Delete", async () => {
    await render();
    expect(button("Delete canary-fixture-01")).not.toBeNull();
    await act(async () => { button("Delete canary-fixture-01")!.click(); });
    const input = document.querySelector<HTMLInputElement>("[role=dialog] input");
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "canary-fixture-01");
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const confirm = [...document.querySelectorAll<HTMLButtonElement>("[role=dialog] button")].find((node) => /^Delete/.test(node.textContent ?? "") && !node.disabled);
    expect(confirm).toBeDefined();
    await act(async () => { confirm!.click(); });
    expect(calls.dispatch.filter((action) => action.type === "deleteBot")).toEqual([expect.objectContaining({ type: "deleteBot", source: "local", botId: "bot-test" })]);
  });
});
