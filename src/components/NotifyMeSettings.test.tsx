// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { notifySurfaceDefaults } from "../../shared/notify-surfaces.mjs";
import { NotifyMeSettings } from "./NotifyMeSettings";
import { notifySurfacesBridge, type NotifyCapabilities, type NotifySurfacesBridge } from "@/lib/notify-surfaces";

vi.mock("@/lib/notify-surfaces", () => ({ notifySurfacesBridge: vi.fn() }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { bots: [
  { id: "helper", name: "Helper" },
  { id: "chief", name: "Chief", chiefOfStaff: true, chiefScope: "workspace" },
  { id: "hidden", name: "Hidden", hidden: true },
] } }) }));

let root: Root, host: HTMLDivElement, prefs: ReturnType<typeof notifySurfaceDefaults>, caps: NotifyCapabilities & { trayHidden?: boolean };
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  prefs = notifySurfaceDefaults("new", "darwin");
  caps = { platform: "darwin", session: null,
    surfaces: Object.fromEntries(Object.keys(prefs.surfaces).map(key => [key, { available: true }])) as NotifyCapabilities["surfaces"] };
  vi.mocked(notifySurfacesBridge).mockReturnValue({
    get: async () => prefs, capabilities: async () => ({ ...caps }), reset: async () => prefs,
    set: vi.fn(async (_key, value) => (prefs = { ...prefs, pinnedBotId: value as string })),
  } as NotifySurfacesBridge);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

it("explains a hidden Mac menu bar icon in the enabled row and clears the message once it is visible", async () => {
  const copy = "Your menu bar is full, so macOS is hiding Murage's icon. Hold Cmd and drag it left, or turn on the notch pill.";
  prefs.surfaces.tray = true;
  caps.trayHidden = true;
  await act(async () => root.render(<NotifyMeSettings />));
  const row = host.querySelector("#notify-me-tray")!.closest("li")!;
  expect(row.textContent).toContain(copy);
  expect(row.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  caps.trayHidden = false;
  await act(async () => window.dispatchEvent(new Event("focus")));
  expect(row.textContent).not.toContain(copy);
});

it("asks for a pin inline, suggests the Chief, and saves only an explicit choice", async () => {
  prefs.surfaces.bubble = true;
  await act(async () => root.render(<NotifyMeSettings />));
  const row = host.querySelector("#notify-me-bubble")!.closest("li")!;
  const chooser = row.querySelector("select")!;
  expect(row.textContent).toContain("Pick a bot to pin");
  expect([...chooser.options].map(option => option.value)).toEqual(["helper", "chief"]);
  expect(chooser.value).toBe("chief");
  const bridge = notifySurfacesBridge()!;
  expect(bridge.set).not.toHaveBeenCalled();
  await act(async () => {
    chooser.value = "helper";
    chooser.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(bridge.set).not.toHaveBeenCalled();
  await act(async () => row.querySelector<HTMLButtonElement>('button[type="button"]:not([role="switch"])')!.click());
  expect(bridge.set).toHaveBeenCalledExactlyOnceWith("pinnedBotId", "helper");
  expect(row.textContent).not.toContain("Pick a bot to pin");
});

it("N11: with the edge dock on, the owner picks the dock's bots; picking saves the list, and the cap is enforced", async () => {
  prefs.surfaces.dock = true;
  const bridge = notifySurfacesBridge()!;
  vi.mocked(bridge.set).mockImplementation(async (key, value) => (prefs = { ...prefs, [key]: value }));
  await act(async () => root.render(<NotifyMeSettings />));
  const row = host.querySelector("#notify-me-dock")!.closest("li")!;
  expect(row.textContent).toContain("Bots in the edge dock");
  const boxes = () => [...row.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  expect(boxes().map(box => box.parentElement!.textContent)).toEqual(["Helper", "Chief"]);
  await act(async () => boxes()[1].click());
  expect(bridge.set).toHaveBeenLastCalledWith("dockBots", ["chief"]);
  expect(boxes()[1].checked).toBe(true);
  // Six picks are the cap: the unpicked bot is disabled. Picks of bots no longer listed never count toward it.
  prefs = { ...prefs, dockBots: ["chief", "a", "b", "c", "d", "e"] };
  await act(async () => root.unmount()); root = createRoot(host);
  await act(async () => root.render(<NotifyMeSettings />));
  const row2 = () => [...host.querySelector("#notify-me-dock")!.closest("li")!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  expect(row2().map(box => box.disabled)).toEqual([false, false]);
  await act(async () => row2()[0].click());
  expect(bridge.set).toHaveBeenLastCalledWith("dockBots", ["chief", "helper"]);
});

// MAIN r196 (Sean: "Hide when idle"): "Chief at the notch" is its own switch under More choices, saved as chiefHome; only
// where the pill exists, and only usable while the pill is on.
it("offers Chief at the notch under More choices, off for a new install, and saves the flip", async () => {
  vi.mocked(notifySurfacesBridge()!.set).mockImplementation(async (key, value) => (prefs = { ...prefs, [key as "chiefHome"]: value as boolean }));
  await act(async () => root.render(<NotifyMeSettings />));
  const label = host.querySelector("#notify-me-flag-chiefHome");
  expect(label, "Chief at the notch is offered").not.toBeNull();
  expect(label!.closest("details")?.querySelector("summary")?.textContent).toBe("More choices");
  expect(label!.textContent).toContain("Chief at the notch");
  const toggle = host.querySelector<HTMLButtonElement>('[aria-labelledby="notify-me-flag-chiefHome"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle.click());
  expect(notifySurfacesBridge()!.set).toHaveBeenCalledWith("chiefHome", true);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
});

it("hides Chief at the notch where there is no pill and disables it while the pill is off", async () => {
  prefs.surfaces.pill = false;
  await act(async () => root.render(<NotifyMeSettings />));
  expect(host.querySelector<HTMLButtonElement>('[aria-labelledby="notify-me-flag-chiefHome"]')?.disabled, "offered but off while the pill is off").toBe(true);
  await act(async () => root.unmount());
  root = createRoot(host);
  caps.surfaces.pill = { available: false, reason: "mac-only" };
  await act(async () => root.render(<NotifyMeSettings />));
  expect(host.querySelector("#notify-me-flag-chiefHome")).toBeNull();
});
