// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// murage-releases#17, MAIN-RULING 2026-12-02T09:45:03Z: an OpenAI-compatible engine is network-only, so it never shows
// Install. With a Models connection that supplies its key it reads as ready; with no key anywhere it says
// "{engine} needs an API key. Add one in Settings → API keys." and its one fix opens Models. One row per site that draws a route line
// (SITES.md): the bot's Model card and the picker (ModelRouteRow), Settings > Models & engines (EnginesSettings) and the
// read-only readout (EnginesReadout). Only the transport (`api`) and the store are fixtures; the rows are the real ones.
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/lib/settings-copy";
import type { InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ connections: [] as unknown[], instances: [] as unknown[], dispatch: vi.fn() }));
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  return {
    ...real,
    api: async (path: string) => {
      if (path === "/api/provider-connections") return { connections: fixture.connections, storage: "encrypted" };
      // What the server answers for an engine with no native updater (server/engine-management.ts, the unsupported branch).
      if (path.startsWith("/api/engine-management/")) return { supported: false, updateAvailable: false, busy: false, message: "Use the engine’s setup guide to install or update on this platform." };
      throw new Error(`no network in this test: ${path}`);
    },
    useStore: () => ({
      state: { ...real.initialState, instances: fixture.instances, shellEnvironment: null },
      dispatch: fixture.dispatch, refreshInstances: async () => {}, flushBotPatches: async () => {},
    }),
  };
});
vi.mock("@/components/today/use-engine-health", () => ({ useEngineHealthAnswer: () => null }));

import { ModelRouteRow } from "./ModelRouteRow";
import { EnginesSettings } from "./EnginesSettings";
import { EnginesReadout } from "./settings/EnginesReadout";
import { NoEngines } from "./NoEngines";
import { ErrorRow } from "./ChatView";
import { EngineChatLinkDialog } from "./EngineChatLinkDialog";

const engine = (driverKind: string, displayName: string): InstanceInfo => ({
  instanceId: `fixture-${driverKind}`, driverKind, displayName, enabled: true,
  snapshot: { state: "unavailable", reason: "No API key yet. Add one in Settings → API keys." },
  models: { default: "", options: [] },
} as InstanceInfo);
// As the server lists it (server/drivers/openai-compat.ts: install is a guide link only, no installer).
const compat = { ...engine("openai-compat", "OpenAI-compatible"), install: { docsUrl: "https://router.invalid/keys" } } as InstanceInfo;
const keyConnection = {
  id: "fixture-router", preset: "openrouter", label: "Fixture router", enabled: true, revision: "r1", baseUrl: "https://router.invalid/api/v1",
  protocol: "openai", configured: true, state: "catalog-ready", catalog: { models: [], stale: false },
};

let root: Root, container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // jsdom has no modal dialogs; the chat-link dialog opens with showModal and closes on unmount.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
  HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false; };
  fixture.dispatch.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const render = async (node: ReactNode) => {
  await act(async () => { root.render(node); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
};

const SITES = [
  { site: "ModelRouteRow", draw: (instance: InstanceInfo) => createElement(ModelRouteRow, { engine: instance, manage: () => fixture.dispatch({ type: "manage" }) }), buttons: true, readyLine: null },
  { site: "EnginesSettings", draw: () => createElement(EnginesSettings), buttons: true, readyLine: "Ready · your key" },
  { site: "EnginesReadout", draw: () => createElement(EnginesReadout), buttons: false, readyLine: "Ready · your key" },
] as const;

describe.each(SITES)("#17 OpenAI-compatible route on $site", ({ draw, buttons, readyLine }) => {
  it("a Models connection supplies the key: ready, never Install", async () => {
    fixture.instances = [compat]; fixture.connections = [keyConnection];
    await render(draw(compat));
    const text = container.textContent ?? "";
    expect(text).not.toContain("not installed");
    expect(container.querySelector('[data-route-fix="install"]')).toBeNull();
    expect(text).not.toMatch(/install/i);
    expect(text).not.toContain("needs an API key");
    if (readyLine) expect(text).toContain(readyLine);
    else expect(container.querySelector("[data-route-fix]")).toBeNull();
  });

  it("no key anywhere: the ruled line, and the one fix opens Models", async () => {
    fixture.instances = [compat];
    fixture.connections = [{ ...keyConnection, enabled: false }, { ...keyConnection, id: "fixture-claude-only", preset: "anthropic", protocol: "anthropic" }];
    await render(draw(compat));
    const text = container.textContent ?? "";
    expect(text).toContain("OpenAI-compatible needs an API key. Add one in Settings → API keys.");
    expect(text).not.toContain("not installed");
    expect(container.querySelector('[data-route-fix="install"]')).toBeNull();
    expect(text).not.toMatch(/install/i);
    if (!buttons) return;
    const fix = container.querySelector<HTMLButtonElement>('[data-route-fix="addKey"]');
    expect(fix?.getAttribute("aria-label")).toBe("Add an API key for OpenAI-compatible");
    await act(async () => { fix!.click(); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models", anchor: "models-heading" });
  });

  it("control: an engine that does install still says so", async () => {
    const cli = engine("qwenAgent", "Qwen Code");
    fixture.instances = [cli]; fixture.connections = [keyConnection];
    await render(draw(cli));
    // Its row says so, or Settings files it under "More engines · 1 not installed on this computer".
    expect(container.textContent).toMatch(/Qwen Code is not installed on this computer\.|1 not installed on this computer/);
  });
});

// MAIN-RULING 2026-12-02T11:43:16Z (ASTRA :13270, FABLE :13275): the same rule on every screen that mounts the setup card
// (EngineSetup): the No Engines wall (NoEngines.tsx:70), a chat's error card (ChatView.tsx:467) and a set-up chat link
// (EngineChatLinkDialog.tsx:39). Each is the real component; the card it draws is the real EngineSetup.
const SETUP_SITES = [
  { site: "NoEngines", draw: () => createElement(NoEngines) },
  { site: "ChatView ErrorRow", draw: (instance: InstanceInfo) => createElement(ErrorRow, { message: "The engine could not start.", setupInstance: instance, onOpenProviderSettings: () => {} }) },
  { site: "EngineChatLinkDialog", draw: (instance: InstanceInfo) => createElement(EngineChatLinkDialog, { show: "set-up", instance, bridge: {} as never, onClose: () => {} }) },
] as const;

describe.each(SETUP_SITES)("#17 OpenAI-compatible setup card on $site", ({ draw }) => {
  it("a Models connection supplies the key: ready, never Install", async () => {
    fixture.instances = [compat]; fixture.connections = [keyConnection];
    await render(draw(compat));
    const text = container.textContent ?? "";
    expect(text).not.toContain("Install OpenAI-compatible");
    expect(text).not.toContain("needs an API key");
    expect(text).toContain("Ready · your key");
  });

  it("no key anywhere: the ruled line, and the one fix opens Models", async () => {
    fixture.instances = [compat];
    fixture.connections = [{ ...keyConnection, enabled: false }];
    await render(draw(compat));
    const text = container.textContent ?? "";
    expect(text).not.toContain("Install OpenAI-compatible");
    expect(text).toContain("OpenAI-compatible needs an API key. Add one in Settings → API keys.");
    const fix = container.querySelector<HTMLButtonElement>('[data-route-fix="addKey"]');
    expect(fix?.getAttribute("aria-label")).toBe("Add an API key for OpenAI-compatible");
    await act(async () => { fix!.click(); });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "models", anchor: "models-heading" });
  });

  it("control: an engine that does install still says Install", async () => {
    const cli = { ...engine("qwenAgent", "Qwen Code"), install: { command: { darwin: "npm i -g fixture-cli", win32: "npm i -g fixture-cli", linux: "npm i -g fixture-cli" } } } as InstanceInfo;
    fixture.instances = [cli]; fixture.connections = [keyConnection];
    await render(draw(cli));
    expect(container.textContent).toContain("Install Qwen Code");
  });
});
