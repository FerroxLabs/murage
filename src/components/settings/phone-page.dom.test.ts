// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// Phone and other devices as a page (settings-page-2 DESIGN.md sections 2, 6 and 7), through the page file the Settings
// shell mounts. The computer behind it is a small fake of the desktop bridge that keeps its own state, so what a row says
// is read back from the computer, never from the press.
import "@/lib/settings-copy";
import { setLocale, t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "@/testing/dom-harness";
// @ts-expect-error untyped main-process module
import { readServeStatus } from "../../../electron/companion-remote-access.mjs";
import { SETTINGS_PAGE_SWITCH } from "@/lib/settings-new-pages";
import { landOnSetting, type LandingElement } from "@/lib/settings-landing";
import { causeWords, linkCause } from "@/lib/phone-access-view";
import type { CompanionRemoteAccess, CompanionState } from "../PhoneSetupFlow";
import type { CompanionAccountState } from "@/types/muragebox";

const navigate = vi.hoisted(() => vi.fn());
const settings = vi.hoisted(() => ({ appSettingsOpen: false, config: {} }));
const offer = vi.hoisted(() => ({ value: { offered: false, flag: false, shareAsk: true, shareAskFlag: true } as object }));
vi.mock("@/state/store", async (load) => ({ ...(await load<object>()), useStore: () => ({ state: settings, dispatch: navigate }), api: async () => offer.value }));
const who = vi.hoisted(() => ({ desktop: true }));
vi.mock("@/lib/use-surface", async (load) => ({ ...(await load<object>()), useDesktopSurface: () => who.desktop }));
const { default: CompanionPage } = await import("./pages/CompanionPage");

const OFF: CompanionRemoteAccess = { on: false, desired: false, url: null, available: true, reason: null, problem: null };
const DOOR = { scheme: "http" as const, host: "computer.example.ts.net", port: 8813 };
const DAY = 86_400_000;
const device = (id: string, name: string, extra: object = {}) => ({ id, name, createdAt: Date.now() - 21 * DAY, lastSeenAt: Date.now() - 2 * 3_600_000, cloudDesktopAccess: false, ...extra });
const localRoute = { lan: "192.168.1.20", endpoints: [{ kind: "lan" as const, url: "http://192.168.1.20:8810", priority: 200 }] };
const lan = (on: boolean) => ({ on, chosen: true, mode: on ? "lan" : null, unencrypted: on, note: null });

const surface = vi.hoisted(() => ({ computer: true as boolean | undefined }));
vi.mock("@/lib/surface", async (load) => ({ ...(await load<object>()), knownComputer: () => surface.computer }));
afterEach(() => { surface.computer = true; });

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { localStorage.setItem(SETTINGS_PAGE_SWITCH, "on"); });
afterEach(() => { cleanup(); document.body.replaceChildren(); vi.unstubAllGlobals(); localStorage.clear(); });

let codes = 0;
async function open(start: Partial<CompanionState>, options: { desktop?: boolean; refuse?: string[]; slow?: Promise<void>; mode?: "simple" | "advanced"; anchor?: string; page?: "companion" | "remote"; account?: CompanionAccountState; startup?: object } = {}) {
  who.desktop = options.desktop ?? true;
  let now = { enabled: true, keepAwake: false, port: 8810, devices: [], pairing: null, browser: DOOR, remoteAccess: OFF, lanPairing: lan(false), tailnetName: "computer.example.ts.net", endpoints: [{ kind: "tailnet", url: "http://computer.example.ts.net:8810", priority: 1 }], ...start } as unknown as CompanionState;
  const calls: string[] = [];
  const does = (name: string, change: (...args: never[]) => Partial<CompanionState>) => async (...args: unknown[]) => {
    calls.push([name, ...args].join(" "));
    if (options.refuse?.includes(name)) throw new Error("no");
    now = { ...now, ...change(...(args as never[])) };
    return now;
  };
  const companion = {
    state: async () => { if (codes > 0) await options.slow; return now; },
    start: does("start", () => ({ enabled: true })),
    stop: does("stop", () => ({ enabled: false })),
    remoteAccess: does("remoteAccess", (on: boolean) => ({ remoteAccess: { ...OFF, on, desired: on } })),
    keepAwake: does("keepAwake", (on: boolean) => ({ keepAwake: on })),
    lanPairing: does("lanPairing", (on: boolean) => ({ lanPairing: lan(on) as never, ...(on ? localRoute : {}) })),
    cloudDesktop: does("cloudDesktop", (id: string, on: boolean) => ({ devices: now.devices.map((each) => (each.id === id ? { ...each, cloudDesktopAccess: on } : each)) })),
    revoke: does("revoke", (id: string) => ({ devices: now.devices.filter((each) => each.id !== id) })),
    refreshTailscale: does("refreshTailscale", () => ({ remoteAccess: { ...OFF, on: true } })),
    pairing: does("pairing", (on: boolean) => ({ pairing: on ? { code: "482916", token: `murage_pair_${String(++codes).repeat(43).slice(0, 43)}`, expiresAt: Date.now() + 300_000 } : null })),
  };
  vi.stubGlobal("muragebox", options.desktop === false ? undefined : { companion, startup: options.startup, companionAccount: options.account && { state: async () => options.account } });
  const view = mount(createElement(CompanionPage, { page: options.page ?? "companion", mode: options.mode ?? "advanced", desktop: who.desktop, cloud: false, anchor: options.anchor ?? null }));
  await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
  return { box: view.container, calls, text: () => view.container.textContent ?? "" };
}
const wait = () => act(async () => { await new Promise((done) => setTimeout(done, 20)); });
const named = (name: string) => [...document.querySelectorAll<HTMLElement>("button,[role=switch]")].find((each) => (each.getAttribute("aria-label") ?? each.textContent) === name);
const press = async (name: string) => { const button = named(name); expect(button, name).toBeTruthy(); await act(async () => { button!.click(); }); await wait(); };
const on = (name: string) => named(name)?.getAttribute("aria-checked");

it.each([
  ["companion", "Get Murage on your phone", ["Install Murage on your phone", "Let your phone reach this computer", "Scan the code", "Write to your bots"], 2],
  ["remote", "Pair a laptop", ["Show the code on this computer", "On the laptop, open that address in a browser", "Type the six numbers"], 0],
] as const)("shows the ordered %s pairing instructions with the code action in its step", async (page, heading, titles, codeStep) => {
  const view = await open({}, { page, mode: "simple" });
  const group = [...view.box.querySelectorAll("section[aria-labelledby]")].find(node => document.getElementById(node.getAttribute("aria-labelledby")!)?.textContent === heading);
  const steps = [...(group?.querySelectorAll("ol > li") ?? [])];
  expect(steps.map(step => step.getAttribute("aria-label"))).toEqual(titles);
  expect(steps[codeStep]?.contains(named("Show the code") ?? null)).toBe(true);
  if (page === "remote") {
    expect(steps[1]?.textContent).toContain("Chrome, Edge or any other browser.");
    expect(steps[0]?.textContent).not.toContain("Chrome, Edge or any other browser.");
  }
  expect(view.calls).toEqual([]);
  await press("Show the code");
  expect(view.calls).toContain("pairing true");
  expect(view.text()).toContain("482916");
});

describe("who gets the redrawn page", () => {
  it("the owner's desktop app with the Settings page on", async () => {
    const page = await open({});
    expect(page.box.querySelector("[data-phone-page]")).not.toBeNull();
  });
  it("with the switch off, today's page stands", async () => {
    localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
    const page = await open({});
    expect(page.box.querySelector("[data-phone-page]")).toBeNull();
    expect(page.text()).toContain("Allow remote access");
  });
  it.each([768, 1024, 1440])("a phone or a browser session never does, at %s wide", async (width) => {
    vi.stubGlobal("innerWidth", width);
    const page = await open({}, { desktop: false });
    expect(page.box.querySelector("[data-phone-page]")).toBeNull();
    expect(page.box.querySelector("[role=switch]")).toBeNull();
  });
});

describe("what it says is what is true", () => {
  it("keeps existing phone account recovery on Your phone while a laptop opens the browser code", async () => {
    const account: CompanionAccountState = { available: true, status: "signed-out", requiresSignIn: true };
    await open({}, { account });
    expect(named("Sign in to pair securely")).toBeTruthy();
    cleanup();
    const laptop = await open({}, { account, page: "remote" });
    expect(named("Sign in to pair securely")).toBeUndefined();
    await press("Show the code");
    expect(laptop.text()).toContain("482916");
    expect(laptop.calls).toContain("pairing true");
  });
  it("counts the devices and says both ways in while both work", async () => {
    const page = await open({ devices: [device("a", "Phone"), device("b", "Laptop")], remoteAccess: { ...OFF, on: true } });
    expect(page.text()).toContain("On. 2 devices can use Murage.The phone app and a browser on your devices can connect. Nothing is open to the public internet.");
  });
  it("says nothing about the public internet while a hosted address stands there", async () => {
    const page = await open({ remoteAccess: { ...OFF, on: true }, endpoints: [{ kind: "hosted", url: "https://home.example.test" }] as never });
    expect(page.text()).toContain("can connect.");
    expect(page.text()).not.toContain("public internet");
  });
  it("does not promise the phone app without the link or Wi-Fi", async () => {
    const page = await open({});
    expect(page.text()).toContain("On. No device added yet.");
    expect(page.text()).toContain("The phone app needs the secure link below.");
  });
  it("shows no device as connected while phone access is off", async () => {
    const page = await open({ enabled: false, devices: [device("a", "Phone")], connectedDeviceIds: ["a"] });
    expect(page.text()).not.toContain("connected now");
    expect(page.text()).not.toContain("How devices connect");
  });
  it("Wi-Fi pairing on: the missing link is on its own row, not the state of the page", async () => {
    const page = await open({ devices: [device("a", "Phone")], lanPairing: lan(true) as never, remoteAccess: { ...OFF, available: false, reason: "missing", problem: "x" } });
    expect(page.box.querySelector("[data-state-block]")!.getAttribute("data-state-block")).toBe("ok");
    expect(page.text()).toContain("Tailscale is not on this computer. What to do: install Tailscale");
  });
});

describe("why the secure link is not on", () => {
  const TARGET = "http://127.0.0.1:8813";
  const web = (handler: object, extra: object = {}) => JSON.stringify({ Web: { "x.example.ts.net:443": { Handlers: handler } }, ...extra });
  // The shell's real sentences, so a changed sentence there turns this red.
  it.each([
    ["unreadable", "{"],
    ["unreadable", "[]"],
    ["unreadable", JSON.stringify({ Web: { "a b:443": {} } })],
    ["funnel", web({ "/": { Proxy: TARGET } }, { AllowFunnel: { "x.example.ts.net:443": true } })],
    ["inUse", web({ "/": { Proxy: "http://127.0.0.1:3000" } })],
    ["inUse", JSON.stringify({ TCP: { 443: { HTTPS: true } } })],
    ["inUse", JSON.stringify({ Web: { "a.example.ts.net:443": {}, "b.example.ts.net:443": {} } })],
  ] as const)("%s, from what the shell read", (cause, raw) => {
    const read = readServeStatus(raw, { proxyTarget: TARGET }) as { conflict?: string };
    expect(read.conflict).toBeTruthy();
    expect(linkCause({ ...OFF, reason: "conflict", problem: read.conflict! })).toBe(cause);
  });
  it("a sentence nobody knows is shown as it came", () => {
    const remote = { ...OFF, reason: "failed" as const, problem: "Tailscale said something new." };
    expect(causeWords(linkCause(remote)!, remote).text).toBe("Tailscale said something new.");
  });
  it.each([["missing", "missing"], ["logged-out", "loggedOut"], ["no-certificates", "noCertificates"], ["unsupported", "tooOld"]] as const)("%s has its own words and remedy", (reason, cause) => {
    const remote = { ...OFF, reason, problem: "raw" };
    expect(linkCause(remote)).toBe(cause);
    const words = causeWords(cause, remote);
    expect(words.text).not.toContain("raw");
    expect(words.text + words.remedy).not.toContain("settings.phone");
  });
  it("stands at the top with what still works, and Check again asks the computer", async () => {
    const page = await open({ remoteAccess: { ...OFF, desired: true, reason: "conflict", problem: "Tailscale's serve configuration could not be read, so Murage will not overwrite it." } });
    expect(page.box.querySelector("[data-state-block=warn]")!.textContent).toContain("On. A browser can sign in. The secure link for the phone app is not on.");
    expect(page.text()).toContain("What to do: press Check again.");
    expect(page.text()).toContain("The reason and what to do are at the top of this page.");
    await press("Check again");
    expect(page.calls).toContain("refreshTailscale");
    expect(page.box.querySelector("[data-state-block=ok]")).not.toBeNull();
  });
});

describe("every action of today's page is here", () => {
  it("turning on asks first, then opens a code", async () => {
    const page = await open({ enabled: false }, { mode: "simple" });
    await press("Turn on");
    expect(page.calls).toEqual([]);
    const dialog = document.querySelector("[role=dialog]")!;
    await act(async () => { [...dialog.querySelectorAll("button")].find((each) => each.textContent === "Turn on")!.click(); });
    await wait(); await wait();
    expect(page.calls.slice(0, 2)).toEqual(["start", "remoteAccess true"]);
    expect(page.text()).toContain("482916");
  });
  it("Add a device shows the code, and Done closes the window it opened", async () => {
    const page = await open({});
    await press("Show the code");
    expect(page.text()).toContain("482916");
    expect(page.text()).toContain("http://computer.example.ts.net:8813");
    expect(document.activeElement?.tagName).toBe("H2");
    await press("Done");
    expect(page.calls.filter((call) => call.startsWith("pairing false"))).toHaveLength(1);
    expect(page.text()).not.toContain("482916");
    expect(named("Show the code")).toBeTruthy();
  });
  it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("the original device list names the phone and asks before removal in %s", async locale => {
    localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
    try {
      expect(await setLocale(locale)).toBe(locale);
      const page = await open({ devices: [device("a", "Pocket"), device("b", "Desk")] });
      const label = sw("settings.phone.removeName", { name: "Pocket" });
      expect(named(label)?.textContent).toBe(sw("settings.phone.remove"));
      await press(label);
      expect(page.calls).toEqual([]);
      expect(document.querySelector('[role="alertdialog"]')?.getAttribute("aria-label")).toBe(t("phone.revoke.title", { name: "Pocket" }));
      await press(t("phone.revoke.confirm"));
      expect(page.calls).toEqual(["revoke a"]);
      expect(named(label)).toBeUndefined();
      expect(named(sw("settings.phone.removeName", { name: "Desk" }))).toBeTruthy();
    } finally { await setLocale("en"); }
  });
  it("removing asks first", async () => {
    const page = await open({ devices: [device("a", "Phone")] });
    await press("Remove Phone");
    expect(page.calls).toEqual([]);
    await press("Remove device");
    expect(page.calls).toEqual(["revoke a"]);
  });
  it("the secure link asks before it turns on and not before it turns off", async () => {
    const page = await open({ remoteAccess: { ...OFF, on: true } });
    await press("Turn off");
    expect(page.calls).toEqual(["remoteAccess false"]);
    await press("Turn on");
    expect(page.calls).toEqual(["remoteAccess false"]);
    expect(document.querySelector("[role=dialog]")).not.toBeNull();
  });
  it("Wi-Fi pairing warns before it turns on", async () => {
    const page = await open({});
    await press("Pairing on the same Wi-Fi");
    expect(page.calls).toEqual([]);
    expect(page.text()).toContain("Pairing on this Wi-Fi is not encrypted.");
    await press("Turn on Wi-Fi pairing");
    expect(page.calls[0]).toBe("lanPairing true");
  });
  it("Saved shows only when the computer has it; a refusal says so and the switch stays", async () => {
    const good = await open({ devices: [device("a", "Phone")] });
    await press("Can view and control a bot's computer: Phone");
    expect(good.calls).toEqual(["cloudDesktop a true"]);
    expect(on("Can view and control a bot's computer: Phone")).toBe("true");
    expect(document.querySelector("[data-saved-mark=saved]")).not.toBeNull();
    cleanup(); document.body.replaceChildren();
    await open({ devices: [device("a", "Phone")] }, { refuse: ["keepAwake"] });
    await press("Keep this computer awake while a phone is paired");
    expect(on("Keep this computer awake while a phone is paired")).toBe("false");
    expect(document.querySelector("[data-saved-mark=failed]")!.textContent).toContain("That didn't save.");
  });
  it("Share and ask stays on the device's row while the fold of its switch is closed", async () => {
    const page = await open({ devices: [device("a", "Phone", { shareAsk: "on" })] });
    expect(on("Share and ask from this phone: Phone")).toBe("true");
    expect(page.box.querySelector("[data-testid=phone-preview-switches]")).toBeNull();
  });
  it("a link to the phone tools opens the fold they are in", async () => {
    const page = await open({}, { anchor: "phone-tools-heading" });
    expect(page.box.querySelector("#phone-tools-heading [data-testid=phone-preview-switches]")).not.toBeNull();
  });
});

describe("a search result lands on its own row, on the redrawn page and on today's", () => {
  it.each(["on", "off"])("each of the four rows stands once with the page switched %s", async (switched) => {
    localStorage.setItem(SETTINGS_PAGE_SWITCH, switched);
    await open({ devices: [device("a", "Phone")] as never }, { anchor: "phone-tools-heading" });
    expect(document.querySelector("[data-setting-control=companion-heading]")).not.toBeNull();
    for (const id of ["phone-secure-link", "phone-wifi-pairing", "phone-keep-awake", "phone-tools-heading"]) expect(document.querySelectorAll(`#${id}`), id).toHaveLength(1);
  });
});

describe("what the page says when the computer cannot answer", () => {
  it("never says there is no device while phone access is off or not answering", async () => {
    const off = await open({ enabled: false, devices: [] });
    expect(off.text()).not.toContain("No devices yet");
    expect(off.text()).toContain("Your devices show here while this is on.");
    cleanup();
    const failed = await open({ enabled: true, devices: [], error: "the companion is not responding" } as never);
    expect(failed.text()).not.toMatch(/No devices yet|Turn this on/);
    expect(failed.text()).toContain("Murage can't read your devices right now.");
  });
  it("keeps the secure link and Wi-Fi switches while phone access is on but not answering", async () => {
    await open({ enabled: true, error: "the companion is not responding", remoteAccess: { ...OFF, on: true, desired: true } } as never);
    expect(document.querySelector("#phone-secure-link")?.textContent).toContain(sw("settings.devices.awayOn"));
    expect(named("Turn off")).toBeDefined();
    expect(document.querySelector("#phone-wifi-pairing")).not.toBeNull();
  });
  it("does not say nothing is open to the internet beside a row that says something is", async () => {
    const page = await open({ devices: [device("a", "Phone")] as never, lanPairing: lan(true) as never, remoteAccess: { ...OFF, reason: "conflict", problem: "Tailscale Funnel already uses port 443" } as never });
    expect(page.text()).toContain("open to the public internet through Tailscale Funnel");
    expect(page.text()).not.toContain("Nothing is open to the public internet");
  });
  it("the four steps for a certificate stand where the page says they do", async () => {
    const page = await open({ devices: [device("a", "Phone")] as never, lanPairing: lan(true) as never, tailnetLogin: "alex", remoteAccess: { ...OFF, reason: "no-certificates", problem: "x" } as never });
    expect(page.box.querySelectorAll("#phone-secure-link ol li")).toHaveLength(4);
  });
});

describe("adding a device", () => {
  it("a new code keeps the card, and Done gives the keyboard back to Add a device", async () => {
    codes = 0;
    let made = () => {};
    const page = await open({}, { slow: new Promise((done) => { made = done; }) });
    await press("Show the code");
    const card = page.box.querySelector("section[aria-label='Add a device']")!;
    expect(card).not.toBeNull();
    await press("New code");
    // The old code is gone, and the computer has not answered yet.
    expect(card.textContent).not.toContain("482916");
    expect(page.box.querySelector("section[aria-label='Add a device']")).toBe(card);
    made(); await wait();
    expect(card.textContent).toContain("482916");
    expect(page.box.querySelector("section[aria-label='Add a device']")).toBe(card);
    await press("Done"); await wait();
    expect(page.box.querySelector("section[aria-label='Add a device']")).toBeNull();
    expect(document.activeElement?.textContent).toBe("Show the code");
  });
  it("the Wi-Fi question stands in view, not inside a fold that can be closed over it", async () => {
    const page = await open({ tailnetName: null as never, endpoints: [] as never });
    await press("Show the code");
    if (!page.box.querySelector("[role=alertdialog]")) await press("Show me the code");
    const question = page.box.querySelector("[role=alertdialog]")!;
    expect(question).not.toBeNull();
    expect(question.closest("[role=region]")).toBeNull();
  });
});

it("R3 a Cloud-paired phone is not the computer", async () => {
  surface.computer = false;
  const page = await open({});
  expect(page.box.querySelector("[data-phone-page]")).toBeNull();
});

it("R3 computer control promises no routine writes", async () => {
  const page = await open({ devices: [device("a", "Phone")] });
  expect(page.text()).toContain("Can view and control a bot's computer");
  expect(page.text()).not.toContain("add and change routines");
});

it("R3 Wi-Fi switch alone never opens pairing", async () => {
  const page = await open({});
  await press("Pairing on the same Wi-Fi");
  await press("Turn on Wi-Fi pairing");
  await wait();
  expect(page.calls).toEqual(["lanPairing true"]);
  expect(on("Pairing on the same Wi-Fi")).toBe("true");
});

it.each(["127.0.0.1", "::1", "localhost"])("R3 no browser QR or manual loopback address (%s)", async (host) => {
  const page = await open({ browser: { ...DOOR, host }, ...localRoute, tailnetName: null as never, lanPairing: lan(true) as never });
  await press("Show the code");
  if (!page.text().includes("482916")) await press("Show me the code");
  expect(page.text()).toContain("482916");
  expect(page.box.querySelector('section[aria-label="Add a device"] [role=img]')).toBeNull();
  expect(page.text()).not.toContain(host);
});

describe.each(["on", "off"])("R3 phone search with switch %s", (switched) => {
  it.each(["phone-secure-link", "phone-wifi-pairing", "phone-keep-awake", "phone-tools-heading"])("lands on visible content for %s with access off", async (anchor) => {
    localStorage.setItem(SETTINGS_PAGE_SWITCH, switched);
    const page = await open({ enabled: false }, { anchor });
    expect(page.box.querySelector("#" + anchor)?.textContent?.trim().length ?? 0).toBeGreaterThan(0);
  });
  it.each(["phone-wifi-pairing", "phone-keep-awake"])("lands on visible content for %s without devices", async (anchor) => {
    localStorage.setItem(SETTINGS_PAGE_SWITCH, switched);
    const page = await open({}, { anchor });
    expect(page.box.querySelector("#" + anchor)?.textContent?.trim().length ?? 0).toBeGreaterThan(0);
  });
});

it("scrolls to the same secure link card it focuses when phone access is off", async () => {
  const anchor = "phone-secure-link";
  const page = await open({ enabled: false }, { anchor });
  const card = document.getElementById(anchor)!;
  const scroll = vi.fn();
  card.scrollIntoView = scroll;
  landOnSetting(card as unknown as LandingElement);
  expect(scroll).toHaveBeenCalledWith({ block: "start" });
  expect(page.box.querySelectorAll("#" + anchor)).toHaveLength(1);
  expect(document.activeElement).toBe(card.querySelector("button"));
});

it("R4 OFF retains the legacy browser QR and typed address", async () => {
  const page = await legacyPairing(DOOR.host);
  expect(page.box.querySelector('[aria-label="Browser sign-in QR code"] svg')).not.toBeNull();
  expect(page.box.querySelector('[data-copy-value="address"]')?.textContent).toBe("http://computer.example.ts.net:8813");
  expect(page.text()).toContain("482916");
});

it("CA10 OFF hides a browser QR and typed address that lead back to the phone", async () => {
  const page = await legacyPairing("127.0.0.1");
  expect(page.box.querySelector('[aria-label="Browser sign-in QR code"] svg')).toBeNull();
  expect(page.box.querySelector('[data-copy-value="address"]')).toBeNull();
  expect(page.text()).not.toContain("127.0.0.1");
});

it.each(["127.0.0.1", "::1", "localhost"])("CA10 OFF keeps the LAN code without the loopback browser link (%s)", async host => {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
  const page = await open({ browser: { ...DOOR, host }, ...localRoute, tailnetName: null as never, lanPairing: lan(true) as never });
  await press("Show me the code");
  expect(page.calls).toContain("pairing true");
  expect(page.text()).toContain("482916");
  expect(page.text()).toContain("can’t use Approve all");
  expect(named("Create a new code")).toBeTruthy();
  expect(named("Show me the code")).toBeFalsy();
  expect(named("Copy sign-in link")).toBeFalsy();
  expect(page.box.querySelector('[aria-label="Browser sign-in QR code"],[data-copy-value="address"]')).toBeNull();
  expect(page.text()).not.toContain(host);
});

async function legacyPairing(host: string | null) {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
  const page = await open({ browser: host ? { ...DOOR, host } : null });
  await press("Show me the code");
  expect(page.calls).toContain("pairing true");
  return page;
}

it("R4 OFF keeps the legacy button without a browser link", async () => {
  const page = await legacyPairing(null);
  expect(page.text()).not.toContain("482916");
  expect(named("Show me the code")).toBeTruthy();
});

it("R4 OFF omits the idle Wi-Fi message", async () => {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
  const page = await open({});
  expect(page.text()).not.toContain("Pairing on the same Wi-Fi");
  expect(named("Show me the code")).toBeTruthy();
});

it.each(["on", "off"])("CJ4 4A4 pairing from Settings (%s) explains range and approval limits", async value => {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, value);
  const page = await open({});
  await press(value === "on" ? "Show the code" : "Show me the code");
  expect(page.text()).toContain("same Wi-Fi");
  expect(page.text()).toContain("can’t use Approve all");
  expect(page.text()).toContain("confirm it’s you in the paired phone app or use this computer");
});

it.each(["prompt", "denied"])("4B7 the paired phone links to its own alert controls (%s)", async permission => {
  const native = await import("@/lib/native-shell");
  vi.spyOn(native, "nativeAvailable").mockResolvedValue(true);
  vi.spyOn(native, "callNative").mockResolvedValue({ permission, enrolled: false });
  try {
    const { PhoneAlertsCard } = await import("../phone/PhoneAlertsCard");
    const card = mount(createElement(PhoneAlertsCard));
    await wait();
    expect(named("Notifications on this phone")).toBeTruthy();
    await press("Notifications on this phone");
    expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings", open: true, section: "general", anchor: "notifications-heading" }));
    expect(native.callNative).toHaveBeenCalledExactlyOnceWith("pushStatus");
    settings.appSettingsOpen = true;
    card.rerender(createElement(PhoneAlertsCard));
    vi.mocked(native.callNative).mockResolvedValue({ permission: "granted", enrolled: true });
    settings.appSettingsOpen = false;
    card.rerender(createElement(PhoneAlertsCard));
    await wait();
    expect(card.container.querySelector("[data-phone-alerts-card]")).toBeNull();
  } finally { settings.appSettingsOpen = false; vi.restoreAllMocks(); }
});

describe("F29 the switch that keeps the computer awake while bots work", () => {
  const LABEL = "Keep this computer awake while bots work";
  /** The desktop app's startup settings; `refuse` is a computer that did not save. */
  const startup = (awakeForWork: boolean | undefined, refuse = false) => {
    let now = { awakeForWork, configurable: true };
    const patches: object[] = [];
    return { patches, bridge: { status: async () => now, onChange: () => () => {}, update: async (patch: { awakeForWork: boolean }) => { patches.push(patch); if (refuse) throw new Error("no"); return (now = { ...now, ...patch }); } } };
  };
  it.each([
    ["phone access off", { enabled: false }],
    ["no phone yet", {}],
    ["a phone", { devices: [device("a", "Phone")] }],
  ] as const)("stands on the phone page with %s, on by default, and saves", async (_name, start) => {
    const app = startup(true);
    await open(start as never, { startup: app.bridge });
    expect(on(LABEL)).toBe("true");
    await press(LABEL);
    expect(app.patches).toEqual([{ awakeForWork: false }]);
    expect(document.querySelector("[data-saved-mark=saved]")).not.toBeNull();
  });
  it("says so when the computer did not save it", async () => {
    await open({}, { startup: startup(true, true).bridge });
    await press(LABEL);
    expect(document.querySelector("[data-saved-mark=failed]")).not.toBeNull();
  });
  it("is not offered by an older desktop app, nor on the laptop page", async () => {
    await open({}, { startup: startup(undefined).bridge });
    expect(named(LABEL)).toBeUndefined();
    cleanup(); document.body.replaceChildren();
    await open({}, { startup: startup(true).bridge, page: "remote" });
    expect(named(LABEL)).toBeUndefined();
  });
});
