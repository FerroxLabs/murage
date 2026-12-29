// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// FUIGOREPOINT-1020: a Fuigo the owner chose outside the managed store stays theirs, and Settings says plainly when it is older
// than the built-in Fuigo, with one action: Use the built-in Fuigo.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstanceInfo } from "@/state/store";
import { EngineManager } from "../../server/engine-management";
import * as native from "../../server/engine-native-install";

const api = vi.fn();
vi.mock("@/state/store", () => ({ api: (...args: unknown[]) => api(...args), useStore: () => ({ refreshInstances: vi.fn(async () => {}) }) }));
import { EngineManagement } from "./EngineManagement";

const older = { supported: true, updateAvailable: false, installedVersion: "1.0.22", latestVersion: "1.0.43", busy: false, source: "custom", bundledAvailable: true, bundledVersion: "1.0.43", olderThanBundled: true,
  message: "This Fuigo is version 1.0.22, older than the built-in Fuigo 1.0.43. With it, Murage can't confirm your approval settings." };
const instance = { instanceId: "fuigo", driverKind: "fuigoAgent", displayName: "Fuigo", snapshot: { state: "available", version: "fuigo 1.0.22" } } as never;
let root: Root, container: HTMLDivElement;
beforeEach(() => { Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); container = document.createElement("div"); document.body.append(container); root = createRoot(container); api.mockReset(); });
afterEach(() => { act(() => root.unmount()); container.remove(); });
const buttons = () => [...container.querySelectorAll("button")].map(node => node.textContent);
async function show(status: Record<string, unknown>) {
  api.mockImplementation(async (_url: string, init?: RequestInit) => init?.body && JSON.parse(String(init.body)).action === "use-bundled" ? { ...status, source: "bundled", olderThanBundled: false, message: "ok" } : status);
  await act(async () => { root.render(createElement(EngineManagement, { instance })); });
  await act(async () => {});
}

it("says an older chosen Fuigo is older than built-in, with one Use the built-in Fuigo action", async () => {
  await show(older);
  expect(container.querySelector('[role="status"]')?.textContent).toBe(older.message);
  expect(buttons().filter(label => label === "Use the built-in Fuigo")).toHaveLength(1);
  expect(buttons()).not.toContain("Use bundled Fuigo");
  await act(async () => { [...container.querySelectorAll("button")].find(node => node.textContent === "Use the built-in Fuigo")!.click(); });
  expect(api).toHaveBeenCalledWith("/api/engine-management/fuigo", { method: "POST", body: JSON.stringify({ action: "use-bundled" }) });
});

it("shows no older notice for a chosen Fuigo at the built-in version", async () => {
  await show({ ...older, installedVersion: "1.0.43", olderThanBundled: false, message: "Your existing Fuigo selection is preserved." });
  expect(buttons()).not.toContain("Use the built-in Fuigo");
  expect(buttons()).toContain("Use bundled Fuigo");
});

it.each(["Install Codex", "Update"])("allows a refused %s again after Claude finishes without another check", async (label) => {
  const nativeEngine = { install: { native: true }, models: { default: "", options: [] } };
  const claude: InstanceInfo = { ...nativeEngine, instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "unavailable" } };
  const codex: InstanceInfo = { ...nativeEngine, instanceId: "codex", driverKind: "codex", displayName: "Codex",
    snapshot: label === "Update" ? { state: "available", version: "1.0.0" } : { state: "unavailable" } };
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(native, "clearDownloads").mockResolvedValue();
  vi.spyOn(native, "installClaudeNative").mockImplementation(async () => {
    await held;
    claude.snapshot = { state: "available", version: "2.0.0" };
    return "2.0.0";
  });
  const stage = vi.spyOn(native, "stageCodexNative").mockResolvedValue({ cli: "codex.exe", candidate: "candidate" });
  const activate = vi.fn(async () => { codex.snapshot = { state: "available", version: "1.1.0" }; });
  const manager = new EngineManager({ root: "fixture", platform: "win32", arch: "x64", activate, isBusy: () => false,
    getInstance: async id => [claude, codex].find(item => item.instanceId === id), fetch: async () => Response.json({ version: "1.1.0" }) });
  api.mockImplementation((url: string, init?: RequestInit) => {
    const id = url.split("/").at(-1)!;
    const action = init?.body && JSON.parse(String(init.body)).action;
    if (action === "install" || action === "update") return manager.install(id);
    return action === "check" ? manager.check(id) : manager.status(id);
  });
  const button = (text: string) => [...container.querySelectorAll("button")].find(node => node.textContent === text)!;
  try {
    await act(async () => { root.render([claude, codex].map(instance => createElement(EngineManagement, { key: instance.instanceId, instance }))); });
    await act(async () => button("Install Claude").click());
    expect(button("Install Claude").disabled).toBe(true);
    await act(async () => button(label).click());
    expect(stage).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect.soft(button(label).disabled).toBe(false);
    if (label === "Install Codex") expect.soft(container.querySelector('[role="alert"]')?.textContent).toBe("Murage is busy. Try again when it has finished.");
    await act(async () => finish());
    expect(button(label).disabled).toBe(false);
    await act(async () => button(label).click());
    expect(activate).toHaveBeenCalledWith("codex", "codex.exe");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally { finish(); vi.restoreAllMocks(); }
});
