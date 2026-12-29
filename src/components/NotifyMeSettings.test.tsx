// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MAX_DOCK_BOTS, notifySurfaceDefaults } from "../../shared/notify-surfaces.mjs";
import { NotifyMeSettings } from "./NotifyMeSettings";
import { notifySurfacesBridge, type NotifyCapabilities, type NotifySurfacesBridge } from "@/lib/notify-surfaces";

vi.mock("@/lib/notify-surfaces", () => ({ notifySurfacesBridge: vi.fn() }));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { bots } }) }));
const initialBots = [
  { id: "helper", name: "Helper" },
  { id: "chief", name: "Chief", chiefOfStaff: true, chiefScope: "workspace" },
  { id: "hidden", name: "Hidden", hidden: true },
];
let bots = initialBots;

let root: Root, host: HTMLDivElement, prefs: ReturnType<typeof notifySurfaceDefaults>, caps: NotifyCapabilities & { trayHidden?: boolean };
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  bots = [...initialBots];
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

async function showDock() {
  prefs.surfaces.dock = true;
  const bridge = notifySurfacesBridge()!;
  vi.mocked(bridge.set).mockImplementation(async (key, value) => (prefs = { ...prefs, [key]: value }));
  await act(async () => root.render(<NotifyMeSettings />));
  const row = host.querySelector("#notify-me-dock")!.closest("li")!;
  const boxes = [...row.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  return { row, boxes, bridge };
}

it.each([
  { name: "fresh", saved: [], pin: null, checked: [false, true] },
  { name: "pinned", saved: [], pin: "helper", checked: [true, true] },
  { name: "gone", saved: ["gone", "hidden"], pin: "helper", checked: [true, true] },
  { name: "saved", saved: ["helper"], pin: "chief", checked: [true, false] },
  { name: "partly gone", saved: ["gone", "helper"], pin: null, checked: [true, false] },
])("dock shows $name picks without saving", async ({ saved, pin, checked }) => {
  prefs.dockBots = saved;
  prefs.pinnedBotId = pin;
  const { boxes, bridge } = await showDock();
  expect(boxes.map(box => box.checked)).toEqual(checked);
  expect(bridge.set).not.toHaveBeenCalled();
});

it("dock never substitutes a team leader for a missing chief", async () => {
  bots = [{ id: "lead", name: "Lead", chiefOfStaff: true, chiefScope: "section" }];
  const { boxes } = await showDock();
  expect(boxes[0].checked).toBe(false);
  await act(async () => boxes[0].click());
  expect(prefs.dockBots).toEqual(["lead"]);
});

it("dock explains the starting pick and limit", async () => {
  const { row } = await showDock();
  expect(row.textContent).toContain(`Pick up to ${MAX_DOCK_BOTS}. Your chief of staff is picked to start with.`);
});

it("dock adds to the chief and pin, then lets the owner remove either", async () => {
  bots.push({ id: "extra", name: "Extra" });
  prefs.pinnedBotId = "helper";
  const { boxes, bridge } = await showDock();
  await act(async () => boxes[2].click());
  expect(bridge.set).toHaveBeenLastCalledWith("dockBots", ["chief", "helper", "extra"]);
  await act(async () => boxes[1].click());
  expect(prefs.dockBots).toEqual(["helper", "extra"]);
  await act(async () => boxes[0].click());
  expect(prefs.dockBots).toEqual(["extra"]);
});

it("dock protects the last pick and still lets the owner switch it off", async () => {
  prefs.dockBots = ["helper"];
  const { boxes, bridge, row } = await showDock();
  await act(async () => boxes[0].click());
  expect(bridge.set).not.toHaveBeenCalled();
  expect(boxes[0].checked).toBe(true);
  expect(boxes[0].disabled).toBe(true);
  await act(async () => row.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
  expect(bridge.set).toHaveBeenCalledExactlyOnceWith("surfaces.dock", false);
});

it("N11: adding a bot keeps the default chief once and ignores removed picks", async () => {
  prefs.pinnedBotId = "chief";
  const { row, boxes, bridge } = await showDock();
  expect(row.textContent).toContain("Bots in the edge dock");
  expect(boxes.map(box => box.parentElement!.textContent)).toEqual(["Helper", "Chief"]);
  await act(async () => boxes[0].click());
  expect(bridge.set).toHaveBeenLastCalledWith("dockBots", ["chief", "helper"]);
  await act(async () => boxes[0].click());
  expect(bridge.set).toHaveBeenLastCalledWith("dockBots", ["chief"]);
  expect(boxes[1].checked).toBe(true);
  prefs.dockBots = ["chief", "a", "b", "c", "d", "e"];
  await act(async () => root.unmount()); root = createRoot(host);
  const { boxes: remaining } = await showDock();
  expect(remaining.map(box => box.disabled)).toEqual([false, true]);
  await act(async () => remaining[0].click());
  expect(bridge.set).toHaveBeenLastCalledWith("dockBots", ["chief", "helper"]);
});

it("dock caps visible picks at six and keeps saved order when a slot opens", async () => {
  const ids = ["a", "b", "c", "d", "e"];
  bots.push(...ids.map(id => ({ id, name: id })));
  prefs.dockBots = [...ids, "helper"];
  const { boxes, bridge } = await showDock();
  expect(boxes[1].disabled).toBe(true);
  await act(async () => boxes[1].click());
  expect(bridge.set).not.toHaveBeenCalled();
  await act(async () => boxes[2].click());
  await act(async () => boxes[1].click());
  expect(prefs.dockBots).toEqual(["b", "c", "d", "e", "helper", "chief"]);
});

// MAIN-RULING r195 (1): the Global shortcut row records the key itself (the first-run chooser sends the owner here), offers a
// suggested key, keeps main's taken-key refusal, and its switch can be flipped only once a key is saved.
it("r195 (1): the Global shortcut row records a key, offers a suggested one, shows a taken key, and enables the switch after a save", async () => {
  const bridge = notifySurfacesBridge()!;
  let refuse = true;
  vi.mocked(bridge.set).mockImplementation((async (key: string, value: unknown) => {
    if (key === "shortcut" && refuse) return { ok: false as const, reason: "taken" as const };
    return (prefs = key === "shortcut" ? { ...prefs, shortcut: value as string | null }
      : { ...prefs, surfaces: { ...prefs.surfaces, shortcut: value === true } });
  }) as NotifySurfacesBridge["set"]);
  await act(async () => root.render(<NotifyMeSettings />));
  const row = host.querySelector("#notify-me-shortcut")!.closest("li")!;
  const toggle = () => row.querySelector<HTMLButtonElement>('[role="switch"]')!;
  const button = (label: string) => [...row.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === label);
  expect(toggle().disabled).toBe(true);
  expect(button("Record a shortcut")).toBeTruthy();
  // The suggested key, refused by main because another app holds it: the refusal shows and nothing is saved.
  await act(async () => button("Use Control+Option+Space")!.click());
  expect(bridge.set).toHaveBeenLastCalledWith("shortcut", "Control+Option+Space");
  expect(row.querySelector('[role="alert"]')?.textContent).toBe("That key is already used by another app.");
  expect(toggle().disabled).toBe(true);
  // A recorded key that main accepts: it shows, the suggestion goes, and the switch can now be turned on.
  refuse = false;
  await act(async () => button("Record a shortcut")!.click());
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", code: "KeyK", ctrlKey: true, altKey: true, bubbles: true })); });
  expect(bridge.set).toHaveBeenLastCalledWith("shortcut", "Control+Alt+K");
  expect(row.querySelector("kbd")?.textContent).toBe("Control+Alt+K");
  expect(button("Use Control+Option+Space")).toBeUndefined();
  expect(toggle().disabled).toBe(false);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => toggle().click());
  expect(bridge.set).toHaveBeenLastCalledWith("surfaces.shortcut", true);
  expect(toggle().getAttribute("aria-checked")).toBe("true");
});

it("r195 (1): Windows and Linux suggest the same key with Alt, and a system without a shortcut portal offers no recorder", async () => {
  caps = { ...caps, platform: "linux" };
  await act(async () => root.render(<NotifyMeSettings />));
  let row = host.querySelector("#notify-me-shortcut")!.closest("li")!;
  expect([...row.querySelectorAll("button")].map(b => b.textContent)).toContain("Use Control+Alt+Space");
  caps = { ...caps, surfaces: { ...caps.surfaces, shortcut: { available: false, reason: "portal-needed" } } };
  await act(async () => root.unmount()); root = createRoot(host);
  await act(async () => root.render(<NotifyMeSettings />));
  row = host.querySelector("#notify-me-shortcut")!.closest("li")!;
  expect(row.textContent).toContain("Needs the desktop's shortcut portal.");
  expect(row.textContent).not.toContain("Record a shortcut");
});

// MAIN-RULING r195 (2): the edge dock shows the bots the owner picks, up to MAX_DOCK_BOTS, not every bot.
it("r195 (2): the Edge dock row says it shows up to the cap of bots you pick, not every bot", async () => {
  await act(async () => root.render(<NotifyMeSettings />));
  const row = host.querySelector("#notify-me-dock")!.closest("li")!;
  expect(row.textContent).toContain(`Up to ${MAX_DOCK_BOTS} bots you pick, in a strip at the edge of the screen.`);
  expect(row.textContent).not.toMatch(/every bot/i);
});

// ASTRA 3e38b14cda High: turning the shortcut on can be refused by main (the key was taken since it was recorded), and Clear must
// not leave the shortcut on so that the next recorded key goes live without the owner's click.
it("r195 (1): a refused switch shows the reason and keeps the row; Clear turns the shortcut off before clearing the key", async () => {
  prefs = { ...prefs, shortcut: "Control+Option+Space" };
  const bridge = notifySurfacesBridge()!;
  let refuse = true;
  vi.mocked(bridge.set).mockImplementation((async (key: string, value: unknown) => {
    if (key === "surfaces.shortcut" && value === true && refuse) return { ok: false as const, reason: "taken" as const };
    return (prefs = key === "shortcut" ? { ...prefs, shortcut: value as string | null }
      : { ...prefs, surfaces: { ...prefs.surfaces, shortcut: value === true } });
  }) as NotifySurfacesBridge["set"]);
  await act(async () => root.render(<NotifyMeSettings />));
  const row = () => host.querySelector("#notify-me-shortcut")!.closest("li")!;
  const toggle = () => row().querySelector<HTMLButtonElement>('[role="switch"]')!;
  await act(async () => toggle().click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe("That key is already used by another app.");
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(row().querySelector("kbd")?.textContent).toBe("Control+Option+Space");
  refuse = false;
  await act(async () => toggle().click());
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  vi.mocked(bridge.set).mockClear();
  await act(async () => [...row().querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Clear")!.click());
  expect(vi.mocked(bridge.set).mock.calls).toEqual([["surfaces.shortcut", false], ["shortcut", null]]);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(toggle().disabled).toBe(true);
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
