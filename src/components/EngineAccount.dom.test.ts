// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { installDOMHarness, mount } from "../testing/dom-harness";
import { EnginesSettings } from "./EnginesSettings";

const { actions, refresh } = vi.hoisted(() => ({ actions: [] as unknown[], refresh: vi.fn(async () => {}) }));
vi.mock("@/state/store", async original => {
  const store = await original<typeof import("@/state/store")>();
  const instances = ["claudeAgent", "cursorAgent", "copilotAgent", "deepseekAgent", "geminiAgent"].map(driverKind => ({
    driverKind, instanceId: driverKind + "-work", displayName: driverKind, cli: driverKind, enabled: true,
    models: { default: "", options: [] }, snapshot: { state: "available", authenticated: true },
    install: ["claudeAgent", "cursorAgent", "copilotAgent"].includes(driverKind) ? { signInCommand: "login" } : undefined,
  }));
  return {
    ...store,
    useStore: () => ({ state: { ...store.initialState, instances }, dispatch: vi.fn(), refreshInstances: refresh }),
    api: async (path: string, init?: RequestInit) => {
      if (path !== "/api/engine-signin-recipe") return {};
      const body = JSON.parse(String(init?.body));
      if (body.action === "account" && body.instanceId === "cursorAgent-work") return { key: true };
      if (body.action === "account" && body.instanceId !== "claudeAgent-work") return {};
      if (body.action === "account") return { name: "work@example.org", account: "a".repeat(64) };
      actions.push(body);
      return { ok: true };
    },
  };
});

afterEach(() => { vi.unstubAllGlobals(); actions.length = 0; refresh.mockClear(); });

it("shows the account and asks once before signing out only the chosen engine", async () => {
  const restore = installDOMHarness();
  vi.stubGlobal("muragebox", { localEngineLogin: {} });
  try {
    await act(async () => { mount(createElement(EnginesSettings)); });
    const button = (text: string) => [...document.querySelectorAll("button")].find(node => node.textContent === text);
    expect(document.body.textContent).toContain("work@example.org");
    expect(document.body.textContent).toContain("/logout");
    expect(document.body.textContent).toContain("remove it where you added it");
    expect(document.body.textContent).toContain("open geminiAgent and use its account settings");
    expect(document.body.textContent).toContain("cursorAgent works with a key, not a signed-in account.");
    expect([...document.querySelectorAll("button")].filter(node => node.textContent === "Sign out")).toHaveLength(1);
    await act(async () => button("Sign out")!.click());
    expect(document.body.textContent).toContain("Other engines and Flux Router stay signed in.");
    await act(async () => button("Cancel")!.click());
    await act(async () => button("Sign out")!.click());
    expect(actions).toEqual([]);
    await act(async () => button("Sign out")!.click());
    expect(actions).toEqual([{ action: "signOut", instanceId: "claudeAgent-work", account: "a".repeat(64) }]);
    expect(refresh).toHaveBeenCalledOnce();
  } finally { restore(); }
});
