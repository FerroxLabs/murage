// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { loadKnownModels } from "../../shared/catalog-model-label";
import { EMPTY_TEAM_MAP_SNAPSHOT } from "../lib/team-map";
import { initialState, type Bot } from "../state/store";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { ChatHeader } from "./ChatHeader";
import { TeamMapPage } from "./TeamMapPage";

const fixture = vi.hoisted(() => ({ bots: [] as Bot[], dispatch: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: { ...initialState, bots: fixture.bots }, dispatch: fixture.dispatch }),
  api: async () => EMPTY_TEAM_MAP_SNAPSHOT,
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./CallControls", () => ({ CallButton: () => null }));
vi.mock("./MemoryLauncher", () => ({ MemoryLauncher: () => null }));
vi.mock("./TaskPicker", () => ({ TaskPicker: () => null }));

let restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});
afterEach(cleanup);
afterAll(() => { restore(); vi.unstubAllGlobals(); });

it.each(["team", "phone"])("H109 hides private model IDs on the %s surface", async surface => {
  const hidden = "private-fixture-model";
  const view = (model: string, title = "") => {
    const bot: Bot = {
      id: "bot", name: "Fixture", threadId: "thread", title, color: "blue", description: "",
      notifications: false, unread: false, activity: "idle", busy: false, messages: [], tasks: [],
      modelSelection: { instanceId: "fixture", model },
    };
    fixture.bots = [bot];
    return surface === "team" ? h(TeamMapPage) : h(ChatHeader, {
      bot, messages: [], mascotMotion: null, findOpen: false, onToggleFind: fixture.dispatch, settingsPanelOpen: false, onToggleSettingsPanel: fixture.dispatch,
    });
  };
  const { container, rerender } = mount(view(hidden));
  if (surface === "phone") act(() => container.querySelector<HTMLButtonElement>("[data-chat-header-more]")!.click());
  const label = () => container.querySelector(surface === "team"
    ? "main .lk-row-meta"
    : "[data-header-menu-item=model] [id]")?.textContent;
  expect(label()).toBe("Custom model");
  await act(async () => { await loadKnownModels(); });
  expect(label()).toBe("Custom model");
  expect(container.innerHTML).not.toContain(hidden);
  rerender(view("claude-opus-5"));
  expect(label()).toBe("Claude Opus 5");
  if (surface === "team") {
    rerender(view(hidden, "Coordinator"));
    expect(label()).toBe("Coordinator");
  }
});
