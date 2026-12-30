// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { setSettingsMode, resetSettingsModeForTest } from "@/lib/settings-mode";
import type { EngineInstall, InstanceInfo } from "@/state/store";
import { EngineSetup } from "./EngineSetup";

const harness = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("@/state/store")>(),
  api: harness.api,
  useStore: () => ({ dispatch: harness.dispatch }),
}));

const npm = "npm install -g fixture-engine";
const install: EngineInstall = { command: { win32: npm, linux: "curl -fsSL https://example.com/install | sh" }, platform: "win32", needsNode: true, nodeMinimum: "22" };
const fixture: InstanceInfo = {
  instanceId: "fixture", displayName: "Fixture Engine", driverKind: "fixtureAgent",
  models: { default: "", options: [] },
  snapshot: { state: "unavailable", reason: "Fixture Engine is missing." },
  install,
};
const missingLine = "Fixture Engine needs Node.js 22 or newer. It isn't on this computer yet.";
const text = () => document.body.textContent ?? "";
const ready = { nodeVersion: "22.0.0", npmVersion: "10.1.0", nodeProblem: null } as const;

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetSettingsModeForTest();
  harness.api.mockReset();
  harness.dispatch.mockReset();
});

it.each([
  ["missing", { nodeVersion: null, npmVersion: null, nodeProblem: "missing" }],
  ["too old", { nodeVersion: "21.8.0", npmVersion: "10.1.0", nodeProblem: "too-old" }],
  ["unreported", undefined],
] as const)("replaces the npm command and terminal controls when Node is %s", (_state, nodeRuntime) => {
  vi.stubGlobal("muragebox", { openEngineSetupTerminal: vi.fn() });
  mount(createElement(EngineSetup, { instance: { ...fixture, install: { ...install, nodeRuntime } } }));
  expect({
    command: text().includes(npm),
    copy: Boolean(document.querySelector('[aria-label="Copy command"]')),
    terminal: text().includes("Open install in Terminal") || text().includes("Open setup window"),
    line: text().includes(missingLine),
    link: document.querySelector<HTMLAnchorElement>('a[href="https://nodejs.org/"]')?.textContent?.trim(),
  }).toEqual({ command: false, copy: false, terminal: false, line: true, link: "Get Node.js" });
});

it("hides npm when Node works but npm is unavailable", () => {
  mount(createElement(EngineSetup, { instance: { ...fixture, install: { ...install, nodeRuntime: { ...ready, npmVersion: null } } } }));
  expect(text()).not.toContain(npm);
  expect(text()).toContain("This installer needs npm. Get Node.js with npm, then check again.");
});

it("Check again refreshes the runtime and offers the npm command", async () => {
  harness.api.mockResolvedValue({ instances: [{ ...fixture, install: { ...install, nodeRuntime: ready } }] });
  function Setup() {
    const [instance, setInstance] = useState(fixture);
    harness.dispatch.mockImplementation(action => { if (action.type === "instances") setInstance(action.instances[0]); });
    return createElement(EngineSetup, { instance });
  }
  mount(createElement(Setup));
  const retry = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Check again");
  const wasOffered = text().includes(npm);
  await act(async () => { retry!.click(); });
  expect({ wasOffered, isOffered: text().includes(npm) }).toEqual({ wasOffered: false, isOffered: true });
  expect(harness.api).toHaveBeenCalledWith("/api/instances?fresh=1");
  expect(text()).not.toContain(missingLine);
});

it("only shows the prerequisite and its link in Advanced for More engines", async () => {
  setSettingsMode("simple");
  mount(createElement(EngineSetup, { instance: fixture, commandInAdvanced: true }));
  expect(text()).not.toContain(missingLine);
  expect(text()).not.toContain(npm);
  await act(async () => { document.querySelector<HTMLButtonElement>("[data-show-install-command]")!.click(); });
  expect(text()).toContain(missingLine);
  expect(text()).not.toContain(npm);
});

it("offers the non-npm route on the server's platform", () => {
  mount(createElement(EngineSetup, { instance: { ...fixture, install: { ...install, platform: "linux" } } }));
  expect(text()).toContain(install.command!.linux);
  expect(text()).not.toContain("Node.js");
});

it("keeps the Copilot preview and names the npm fallback without gating GitHub's installer", () => {
  mount(createElement(EngineSetup, { instance: { ...fixture, driverKind: "copilotAgent", displayName: "GitHub Copilot", install: {
    platform: "win32", command: { win32: "winget install GitHub.Copilot" }, docsUrl: "https://docs.github.com/",
  } } }));
  expect(text()).toContain("winget install GitHub.Copilot");
  expect(text()).toContain("The npm fallback in GitHub's setup guide needs Node.js 22 or newer.");
  expect(text()).toContain("GitHub Copilot runs through your own Copilot CLI");
});

it("installs through desktop management and shows the install failure without a generic recheck", async () => {
  const openEngineSetupTerminal = vi.fn();
  vi.stubGlobal("muragebox", { openEngineSetupTerminal });
  harness.api.mockRejectedValueOnce(new Error("The disk is full. Free up some space, then try again."));
  mount(createElement(EngineSetup, { instance: { ...fixture, install: { ...install, nodeRuntime: ready } } }));
  const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent === "Install Fixture Engine");
  expect(button).toBeDefined();
  await act(async () => { button!.click(); });
  expect(harness.api).toHaveBeenCalledWith("/api/engine-management/fixture", { method: "POST", body: JSON.stringify({ action: "install-npm" }) });
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Free up some space");
  expect(openEngineSetupTerminal).not.toHaveBeenCalled();
  harness.api.mockResolvedValueOnce({}).mockResolvedValueOnce({ instances: [fixture] });
  await act(async () => { button!.click(); });
  expect(harness.api).toHaveBeenLastCalledWith("/api/instances?fresh=1");
});

it("distinguishes an installed MiniMax CLI from a missing account key", async () => {
  vi.stubGlobal("muragebox", { openEngineSetupTerminal: vi.fn() });
  const mini = { ...fixture, driverKind: "minimax", snapshot: { state: "unavailable", reason: "Add a MiniMax API key." } as const,
    install: { ...install, nodeRuntime: ready } };
  harness.api.mockResolvedValueOnce({ npmUpdate: true }).mockResolvedValueOnce({ instances: [mini] });
  mount(createElement(EngineSetup, { instance: mini }));
  await act(async () => { Array.from(document.querySelectorAll("button")).find(item => item.textContent === "Install Fixture Engine")?.click(); });
  expect(document.querySelector('[role="status"]')?.textContent ?? "").toMatch(/installed.*API key/i);
  expect(text()).not.toContain("not detected");
});

it("offers the Windows ARM64 Codex installer and sends only the engine action", async () => {
  const { CodexDriver } = await import("../../server/drivers/codex.ts");
  const original = process;
  const recipe = () => {
    vi.stubGlobal("process", Object.create(original, { platform: { value: "win32" }, arch: { value: "arm64" } }));
    try { return CodexDriver.install; } finally { vi.unstubAllGlobals(); }
  };
  const instance = { ...fixture, driverKind: "codex", instanceId: "codex", displayName: "Codex",
    install: { ...recipe(), platform: "win32" as const, nodeRuntime: ready } };
  vi.stubGlobal("muragebox", { openEngineSetupTerminal: vi.fn() });
  harness.api.mockResolvedValue({});
  mount(createElement(EngineSetup, { instance }));
  const installButton = [...document.querySelectorAll("button")].find(button => button.textContent === "Install Codex");
  expect(installButton).toBeDefined();
  await act(async () => { installButton!.click(); });
  expect(harness.api).toHaveBeenCalledWith("/api/engine-management/codex", { method: "POST", body: JSON.stringify({ action: "install-npm" }) });
});

it("explains quit and offers Stop during a silent desktop install", async () => {
  vi.stubGlobal("muragebox", { openEngineSetupTerminal: vi.fn() });
  const url = "/api/engine-management/fixture";
  let finish: (value: object) => void = () => {};
  harness.api.mockImplementation(async (_path: string, init?: RequestInit) => {
    const action = init && JSON.parse(String(init.body)).action;
    if (action === "install-npm") return new Promise(resolve => { finish = resolve; });
    if (action === "stop") finish({});
    return { instances: [fixture], busy: true, installing: true };
  });
  mount(createElement(EngineSetup, { instance: { ...fixture, install: { ...install, nodeRuntime: ready } } }));
  const button = (label: string) => [...document.querySelectorAll("button")].find(node => node.textContent === label);
  await act(async () => { button("Install Fixture Engine")!.click(); });
  try {
    expect(text()).toMatch(/still working/i);
    expect(text()).toMatch(/quit.*stop/i);
    expect(button("Stop")?.disabled).toBe(false);
    await act(async () => { button("Stop")!.click(); });
    expect(harness.api).toHaveBeenCalledWith(url, { method: "POST", body: JSON.stringify({ action: "stop" }) });
    expect(button("Stop")).toBeUndefined();
  } finally { await act(async () => finish({})); }
});
