// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SU11 (SWEEP-1210 uideadend), one row per site: each place that offered nothing now has its one action or its one explaining line.
// (a) Settings > Models & engines: a signed-in engine on this computer offers its own sign-in again (use another account).
// (b) Connected tools, "Use my own app": the form says how to stop using it.
// (c) Bot email "not on for your account yet": Check again reads the status afresh.
// (c2) Bot email "Checking" in Settings > Bot email and in the bot's Email section, and the bot's email read failing: Check again.
// (d) A closed project on a phone or the web: the banner says where Reopen is.
// Only the transport (`api`) and the store are fixtures; the components are the real ones. New copy is asserted as literal text, so a
// run on the pre-fix sha (where those locale keys do not exist) fails on the missing line, not on an undefined key.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ instances: [] as unknown[], calls: [] as string[], dispatch: vi.fn(), config: { flux: { configured: true } } as Record<string, unknown> }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  return {
    ...real,
    api: async (path: string) => {
      fixture.calls.push(path);
      if (path === "/api/provider-connections") return { connections: [], storage: "encrypted" };
      if (path.startsWith("/api/engine-management/")) return { supported: false, updateAvailable: false, busy: false, message: "" };
      if (path.startsWith("/api/email/status")) return { enabled: false };
      if (path.startsWith("/api/email/bots/")) throw new Error("bot email read failed");
      throw new Error(`no network in this test: ${path}`);
    },
    useStore: () => ({
      state: { ...real.initialState, instances: fixture.instances, shellEnvironment: null, config: fixture.config, bots: [], botSettingsIntent: null },
      dispatch: fixture.dispatch, refreshInstances: async () => {}, flushBotPatches: async () => {},
    }),
  };
});
vi.mock("@/components/today/use-engine-health", () => ({ useEngineHealthAnswer: () => null }));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useDesktopSurface: () => true }));

import "@/lib/settings-copy";
import { EnginesSettings } from "./EnginesSettings";
import { McpOwnAppForm } from "./McpOwnAppForm";
import { BotEmailAccountCard, BotEmailSection, BotEmailStub } from "./BotEmailSettings";
import { ProjectLifecycleBanner } from "./ProjectLifecycleBanner";
import { t } from "@/lib/i18n";

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  fixture.calls.length = 0; fixture.dispatch.mockClear();
  (window as unknown as { muragebox: unknown }).muragebox = { localEngineLogin: { preview: vi.fn(), start: vi.fn(), stop: vi.fn(), openTerminal: vi.fn(), onData: () => () => {}, onClosed: () => () => {} } };
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); delete (window as unknown as { muragebox?: unknown }).muragebox; });
const render = async (node: ReactNode) => {
  await act(async () => { root.render(node); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};
const buttons = () => [...container.querySelectorAll("button")];

describe("SU11 every site has its one action or line", () => {
  it("(a) a signed-in engine on this computer offers its sign-in again, to use another account", async () => {
    fixture.instances = [{
      instanceId: "fixture-claude", driverKind: "claude", displayName: "Claude Code", enabled: true,
      snapshot: { state: "available", authenticated: true }, models: { default: "m", options: [] },
      install: { signInCommand: "claude /login", docsUrl: "https://docs.invalid" },
    } as unknown as InstanceInfo];
    await render(createElement(EnginesSettings));
    const block = container.querySelector('[data-testid="engine-other-account"]');
    expect(block?.textContent ?? "").toContain("Signed in. To use another account, sign in again here.");
    expect(block?.querySelector("[data-engine-signin-button]")?.textContent).toContain(t("engineSignIn.button", { name: "Claude Code" }));
  });

  it("(b) Use my own app says how to stop using it", async () => {
    await render(createElement(McpOwnAppForm, { name: "notes", save: vi.fn() as never }));
    expect(container.querySelector('[data-testid="mcp-own-app-undo"]')?.textContent).toBe("To stop using your own app for this tool, remove the tool and add it again.");
  });

  it("(c) bot email not on yet: Check again reads the status afresh and hands it on", async () => {
    const onStatus = vi.fn();
    await render(createElement(BotEmailStub, { status: { kind: "off" }, testId: "stub", onStatus }));
    const again = buttons().find((node) => node.textContent === "Check again");
    expect(again, "a Check again on the not-on-yet line").toBeDefined();
    await act(async () => { again!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(fixture.calls).toContain("/api/email/status?refresh=1");
    expect(onStatus).toHaveBeenCalledWith({ kind: "off" });
  });

  // Astra :21319: both "Checking" views returned a card with the line and no action (BotEmailSettings.tsx:215, :298 at b6a4f3bd4e).
  it.each([["Settings > Bot email", "account"], ["the bot's Email section", "section"]])("(c2) bot email Checking in %s keeps its line and has Check again", async (_where, which) => {
    const status = { kind: "checking" as const, note: "Waiting for confirmation" };
    const bot = { id: "bot-1", name: "Ada", threadId: "thread-1" };
    await render(which === "account" ? createElement(BotEmailAccountCard, { status }) : createElement(BotEmailSection, { bot, status }));
    expect(container.textContent).toContain("Waiting for confirmation");
    fixture.calls.length = 0;
    const again = buttons().find((node) => node.textContent === "Check again");
    expect(again, "a Check again on the Checking line").toBeDefined();
    await act(async () => { again!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(fixture.calls).toContain("/api/email/status?refresh=1");
  });

  it("(c2) the bot's own email read failed: Check again reads it again", async () => {
    const status = { kind: "on", view: { enabled: true, accountState: "active", removing: [], limits: {} } } as never;
    await render(createElement(BotEmailSection, { bot: { id: "bot-1", name: "Ada", threadId: "thread-1" }, status }));
    expect(fixture.calls.filter((path) => path === "/api/email/bots/bot-1")).toHaveLength(1);
    const again = buttons().find((node) => node.textContent === "Check again");
    expect(again, "a Check again on the could-not-read line").toBeDefined();
    await act(async () => { again!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(fixture.calls.filter((path) => path === "/api/email/bots/bot-1")).toHaveLength(2);
  });

  it("(d) a closed project with no Reopen here says where to reopen it", async () => {
    await render(createElement(ProjectLifecycleBanner, { closing: false, closed: true, reopening: false }));
    expect(container.querySelector('[data-testid="project-reopen-needs-app"]')?.textContent).toBe("Reopen it from the Murage app on your computer.");
    await render(createElement(ProjectLifecycleBanner, { closing: false, closed: true, reopening: false, onReopen: () => {} }));
    expect(container.querySelector('[data-testid="project-reopen-needs-app"]')).toBeNull();
    expect(buttons().map((node) => node.textContent)).toContain(t("projects.lifecycle.reopen"));
  });
});

it("local evidence keeps sign-in available without claiming an account", async () => {
  fixture.instances = [{
    instanceId: "fixture", driverKind: "copilotAgent", displayName: "Copilot", enabled: true,
    snapshot: { state: "available", signInAnswerIsLocalHint: true, authUnverified: true }, models: { default: "m", options: [] },
    install: { signInCommand: "copilot login", docsUrl: "https://docs.invalid" },
  } as unknown as InstanceInfo];
  await render(createElement(EnginesSettings));
  expect(container.textContent).not.toContain("Signed in.");
  expect(container.querySelector("[data-engine-signin-button]")?.textContent ?? "").toContain(t("engineSignIn.button", { name: "Copilot" }));
});
