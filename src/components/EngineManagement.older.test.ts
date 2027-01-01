// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// FUIGOREPOINT-1020: a Fuigo the owner chose outside the managed store stays theirs, and Settings says plainly when it is older
// than the built-in Fuigo, with one action: Use the built-in Fuigo.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { InstanceInfo } from "@/state/store";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTempDir } from "../../server/testing/cleanup";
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

it("offers a managed npm update once a newly installed engine appears", async () => {
  const refresh = { supported: false, updateAvailable: false, busy: false, message: "" };
  api.mockResolvedValueOnce(refresh).mockResolvedValue({ ...refresh, npmUpdate: true });
  const render = (state: string) => root.render(createElement(EngineManagement, { instance: {
    instanceId: "cline", displayName: "Cline", driverKind: "clineAgent", snapshot: { state },
  } as never }));
  await act(async () => render("unavailable"));
  expect(buttons()).not.toContain("Update Cline");
  await act(async () => render("available"));
  expect(buttons()).toContain("Update Cline");
  await act(async () => { document.querySelector("button")!.click(); });
  expect(api).toHaveBeenCalledWith("/api/engine-management/cline", { method: "POST", body: JSON.stringify({ action: "update-npm" }) });
});

it("offers the new Claude copy in place of another install and uses it on request", async () => {
  const missing = { supported: true, updateAvailable: false, message: "", busy: false };
  api.mockImplementation(async (_url: string, init?: RequestInit) => {
    const action = init?.body && JSON.parse(String(init.body)).action;
    if (action === "install") return { ...missing, replacement: "2.1.316" };
    if (action === "use-managed") return { ...missing, supported: false, installedVersion: "2.1.316" };
    return missing;
  });
  const selected = { instanceId: "lost", driverKind: "claudeAgent", displayName: "Claude Code", cli: "/gone", snapshot: { state: "unavailable" }, install: { native: true } };
  await act(async () => { root.render(createElement(EngineManagement, { instance: selected as never })); });
  await act(async () => { [...container.querySelectorAll("button")].find(node => node.textContent?.includes("Install"))!.click(); });
  expect(container.textContent).toContain("2.1.316");
  expect(buttons()).toContain("Use this Claude Code");
  await act(async () => { [...container.querySelectorAll("button")].find(node => node.textContent === "Use this Claude Code")!.click(); });
  expect(api).toHaveBeenCalledWith("/api/engine-management/lost", { method: "POST", body: JSON.stringify({ action: "use-managed" }) });
});

it("identifies which Claude is in use after the update refresh", async () => {
  api.mockImplementation(async (path: string) => path.includes("claude-update")
    ? { version: "2.1.316", native: true }
    : { supported: false, updateAvailable: false, busy: false, message: "" });
  const render = (state: string) => root.render(createElement(EngineManagement, { instance: {
    instanceId: "main", driverKind: "claudeAgent", displayName: "Claude Code", cli: state === "available" ? "/home/fixture/.local/bin/claude" : undefined,
    snapshot: { state, version: state === "available" ? "2.1.316" : "2.1.200" }, install: { native: true },
  } as never }));
  await act(async () => render("unavailable"));
  await act(async () => { container.querySelector("button")!.click(); });
  await act(async () => render("available"));
  expect(container.textContent).toContain(".local/bin");
  expect(container.textContent).toContain("2.1.316");
});

it("keeps Stop available while a native download is still working", async () => {
  const missing = { supported: true, updateAvailable: false, message: "", busy: false };
  let finish: (value: object) => void = () => {};
  api.mockImplementation(async (_url: string, init?: RequestInit) => {
    const action = init?.body && JSON.parse(String(init.body)).action;
    if (action === "install") return new Promise(resolve => { finish = resolve; });
    if (action === "stop") finish(missing);
    return missing;
  });
  const selected = { instanceId: "codex", driverKind: "codex", displayName: "Codex", snapshot: { state: "unavailable" }, install: { native: true } };
  await act(async () => { root.render(createElement(EngineManagement, { instance: selected as never })); });
  await act(async () => { container.querySelector("button")!.click(); });
  try {
    expect(container.textContent).toMatch(/quit.*stop/i);
    await act(async () => { [...container.querySelectorAll("button")].find(node => node.textContent === "Stop")!.click(); });
    expect(api).toHaveBeenCalledWith("/api/engine-management/codex", { method: "POST", body: JSON.stringify({ action: "stop" }) });
  } finally { await act(async () => finish(missing)); }
});

it.each(["Install Codex", "Update"])("allows a refused %s again after Claude finishes without another check", async (label) => {
  const nativeEngine = { install: { native: true }, models: { default: "", options: [] } };
  const claude: InstanceInfo = { ...nativeEngine, instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", snapshot: { state: "unavailable" } };
  const codex: InstanceInfo = { ...nativeEngine, instanceId: "codex", driverKind: "codex", displayName: "Codex",
    snapshot: label === "Update" ? { state: "available", version: "1.0.0" } : { state: "unavailable" } };
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const dir = await mkdtemp(join(tmpdir(), "engine-retry-"));
  const candidate = await mkdtemp(join(dir, "codex-1.1.0-"));
  const cli = join(candidate, "codex.exe");
  await writeFile(cli, "verified");
  let installing: Promise<unknown> | undefined;
  vi.spyOn(native, "installClaudeNative").mockImplementation(async ({ candidate }) => {
    await held;
    const bin = join(candidate, ".local", "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(join(bin, "claude.exe"), "verified");
    claude.snapshot = { state: "available", version: "2.0.0" };
    return "2.0.0";
  });
  const stage = vi.spyOn(native, "stageCodexNative").mockResolvedValue({ cli, candidate });
  const activate = vi.fn(async (id: string) => { if (id === "codex") codex.snapshot = { state: "available", version: "1.1.0" }; });
  const manager = new EngineManager({ root: dir, run: async () => "2.0.0", platform: "win32", arch: "x64", activate, isBusy: () => false,
    getInstance: async id => [claude, codex].find(item => item.instanceId === id), fetch: async () => Response.json({ version: "1.1.0" }) });
  api.mockImplementation((url: string, init?: RequestInit) => {
    const id = url.split("/").at(-1)!;
    const action = init?.body && JSON.parse(String(init.body)).action;
    if (action === "install" || action === "update") {
      const job = manager.install(id);
      if (id === "claude" || !installing) installing = job;
      return job;
    }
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
    await act(async () => { finish(); await installing; });
    expect(activate).toHaveBeenCalledWith("claude", expect.stringContaining(".local"), null);
    installing = undefined;
    expect(button(label).disabled).toBe(false);
    await act(async () => { button(label).click(); await installing; });
    expect(activate).toHaveBeenCalledWith("codex", cli, null);
    expect(container.querySelector('[role="alert"]')).toBeNull();
  } finally { finish(); await installing?.catch(() => {}); vi.restoreAllMocks(); await removeTempDir(dir); }
});

it("notices a native update finish after Settings remounts", async () => {
  const codex: InstanceInfo = { instanceId: "codex", driverKind: "codex", displayName: "Codex", install: { native: true },
    models: { default: "", options: [] }, snapshot: { state: "available", version: "1.0.0" } };
  const dir = await mkdtemp(join(tmpdir(), "engine-update-"));
  const candidate = await mkdtemp(join(dir, "codex-1.1.0-"));
  const cli = join(candidate, "codex.exe");
  await writeFile(cli, "verified");
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const stage = vi.spyOn(native, "stageCodexNative").mockImplementation(async () => { await held; return { candidate, cli }; });
  const manager = new EngineManager({ root: dir, platform: "win32", arch: "x64", isBusy: () => false,
    getInstance: async () => codex, fetch: async () => Response.json({ version: "1.1.0" }),
    activate: async () => { codex.snapshot = { state: "available", version: "1.1.0" }; } });
  let update: Promise<unknown> | undefined;
  api.mockImplementation((_url: string, init?: RequestInit) => {
    const action = init?.body && JSON.parse(String(init.body)).action;
    if (action === "update") return update = manager.install("codex");
    return action === "check" ? manager.check("codex") : manager.status("codex");
  });
  const mount = () => act(async () => root.render(createElement(EngineManagement, { instance: codex })));
  try {
    await mount();
    await act(async () => { [...container.querySelectorAll("button")].find(node => node.textContent === "Update")!.click(); });
    await vi.waitFor(() => expect(stage).toHaveBeenCalled());
    await act(async () => root.render(null));
    vi.useFakeTimers();
    await mount();
    expect(buttons()).toContain("Stop");
    expect(container.textContent).toContain("Still working");
    await act(async () => { finish(); await update; });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(buttons()).not.toContain("Stop");
    expect(container.textContent).not.toContain("Still working");
    expect(container.textContent).toContain("Murage keeps your current engine");
    expect(buttons()).not.toContain("Update");
    api.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(api).not.toHaveBeenCalled();
  } finally { finish(); vi.useRealTimers(); await update; stage.mockRestore(); await removeTempDir(dir); }
});

it.each([
  ["Update Cline", "update-npm", "clineAgent", { npmUpdate: true }],
  ["Use this Claude Code", "use-managed", "claudeAgent", { replacement: "2.1.316" }],
] as const)("a refused %s shows the failure and lets the owner try again", async (label, action, driverKind, offer) => {
  const status = { supported: false, ...offer };
  const entry = { instanceId: "local", displayName: driverKind === "clineAgent" ? "Cline" : "Claude Code", driverKind, snapshot: { state: "available" } };
  api.mockResolvedValue(status);
  await act(async () => { root.render(createElement(EngineManagement, { instance: entry as InstanceInfo })); });
  const button = () => [...container.querySelectorAll("button")].find(node => node.textContent === label)!;
  let refuse!: (error: Error) => void;
  api.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
  const first = button();
  await act(async () => first.click());
  expect(first.disabled).toBe(true);
  expect(api).toHaveBeenLastCalledWith("/api/engine-management/local", { method: "POST", body: JSON.stringify({ action }) });
  await act(async () => refuse(new Error("Update refused")));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Update refused");
  expect(button().disabled).toBe(false);
  api.mockResolvedValueOnce({ supported: false, message: "Ready again" });
  await act(async () => button().click());
  expect(container.textContent).toContain("Ready again");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
