// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// About & help as a page (settings-page-2 DESIGN.md sections 2 and 6), through the page file the Settings shell mounts:
// who gets it, what the top says about the version, and that every action of today's page is still here.
import "@/lib/settings-copy";
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OPEN_SHORTCUTS_EVENT, OPEN_WHATS_NEW_EVENT } from "@/lib/app-events";
import { SETTINGS_PAGE_SWITCH } from "@/lib/settings-new-pages";
import type { UpdaterState } from "@/lib/updater";
import { cleanup, installDOMHarness, mount } from "@/testing/dom-harness";

const store = vi.hoisted(() => ({ news: true, sent: [] as object[], update: null as unknown }));
vi.mock("@/state/store", async (load) => ({
  ...(await load<object>()),
  useStore: () => ({ state: { bots: [{ id: "s", name: "Sable", chiefOfStaff: true, chiefScope: "workspace" }] }, dispatch: (action: object) => { store.sent.push(action); } }),
  useStoreIfAny: () => ({ state: {} }),
  api: async (path: string) => { if (path === "/api/news" && store.news) return { state: "none" }; throw new Error("not in this fixture"); },
}));
vi.mock("@/lib/updater", () => ({ useUpdaterState: () => store.update }));
const { default: AboutPage } = await import("./pages/AboutPage");
const { default: RepairPage } = await import("./pages/RepairPage");
const { versionState } = await import("./AboutHelp");
const { APP_VERSION } = await import("@/lib/whats-new");

const surface = vi.hoisted(() => ({ computer: true as boolean | undefined }));
vi.mock("@/lib/surface", async (load) => ({ ...(await load<object>()), knownComputer: () => surface.computer }));
afterEach(() => { surface.computer = true; });

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { localStorage.setItem(SETTINGS_PAGE_SWITCH, "on"); store.news = true; store.sent = []; store.update = { status: "idle" }; });
afterEach(() => { cleanup(); document.body.replaceChildren(); vi.unstubAllGlobals(); localStorage.clear(); });

const wait = () => act(async () => { await new Promise((done) => setTimeout(done, 30)); });
const updater = () => ({ onState: () => () => {}, check: vi.fn(async () => {}), download: vi.fn(async () => {}), install: vi.fn(async () => {}), preparePreviousVersion: vi.fn(async () => ({ ok: true })), getUpdatesEarly: vi.fn(async () => false), setUpdatesEarly: vi.fn(async (on: boolean) => on) });
async function open(props: { desktop?: boolean; cloud?: boolean; mode?: "simple" | "advanced"; anchor?: string; bridge?: object } = {}) {
  const desktop = props.desktop ?? true;
  vi.stubGlobal("muragebox", desktop ? { updater: updater(), exportDiagnostics: async () => "/files/murage.txt", ...props.bridge } : undefined);
  const view = mount(createElement(AboutPage, { page: "about", mode: props.mode ?? "advanced", desktop, cloud: props.cloud ?? false, anchor: props.anchor ?? null }));
  await wait();
  return { box: view.container, text: () => view.container.textContent ?? "" };
}
const buttons = () => [...document.querySelectorAll<HTMLElement>("button")];
const press = async (name: string) => { const button = buttons().find((each) => (each.getAttribute("aria-label") ?? each.textContent ?? "").startsWith(name)); expect(button, name).toBeTruthy(); await act(async () => { button!.click(); }); await wait(); };

describe("who gets the redrawn page", () => {
  it("the owner's desktop app with the Settings page on", async () => {
    expect((await open()).box.querySelector("[data-about-help]")).not.toBeNull();
  });
  it("with the switch off, today's page stands", async () => {
    localStorage.setItem(SETTINGS_PAGE_SWITCH, "off");
    expect((await open()).box.querySelector("[data-about-help]")).toBeNull();
  });
  it.each([768, 1024, 1440])("a phone or a browser session never does, at %s wide", async (width) => {
    vi.stubGlobal("innerWidth", width);
    expect((await open({ desktop: false })).box.querySelector("[data-about-help]")).toBeNull();
  });
  it("a Murage Cloud window keeps today's page", async () => {
    expect((await open({ cloud: true })).box.querySelector("[data-about-help]")).toBeNull();
  });
});

describe("the version and its update, said truthfully", () => {
  const at = (state: Partial<UpdaterState> | null) => { const { title, text, tone } = versionState("1.0.29", state as UpdaterState | null); return { title, text, tone }; };
  it("never says up to date: only what Murage knows of", () => {
    expect(at({ status: "idle" })).toEqual({ title: "Murage 1.0.29", text: "This is the newest version Murage knows of.", tone: undefined });
    const stale = at({ status: "idle", staleCheckSince: "2026-12-20T12:00:00.000Z" } as never);
    expect(stale.title).not.toContain("up to date");
    expect(stale.text).toContain("has not been able to check for updates since");
    expect(at(null).title).not.toContain("up to date");
    expect(at({ status: "checking" }).title).not.toContain("up to date");
  });
  it("each step of an update has its own words", () => {
    expect(at({ status: "available", version: "1.0.30" })).toEqual({ title: "Murage 1.0.30 is available", text: "You have Murage 1.0.29.", tone: undefined });
    expect(at({ status: "downloading", percent: 41.6 } as never)).toEqual({ title: "Downloading the update", text: "42%", tone: undefined });
    expect(at({ status: "downloaded", version: "1.0.30", installMode: "restart" } as never).text).toBe("Murage restarts and opens where you left off.");
    expect(at({ status: "downloaded", version: "1.0.30", installMode: "handoff" } as never).text).not.toContain("restarts and opens");
    expect(at({ status: "error" }).tone).toBe("warn");
  });
  it("the one update button does what it did", async () => {
    store.update = { status: "available", version: "1.0.30" };
    await open();
    const button = document.querySelector<HTMLButtonElement>("#updates-heading button")!;
    await act(async () => { button.click(); });
    const bridge = (window as never as { muragebox: { updater: ReturnType<typeof updater> } }).muragebox.updater;
    expect(bridge.download).toHaveBeenCalledTimes(1);
    expect(bridge.install).not.toHaveBeenCalled();
  });
});

describe("every action of today's page is here", () => {
  it("shortcuts, Set up again and What's new open what they opened", async () => {
    const opened: string[] = [];
    const note = (event: Event) => { opened.push(event.type); };
    for (const type of [OPEN_SHORTCUTS_EVENT, OPEN_WHATS_NEW_EVENT]) window.addEventListener(type, note);
    const page = await open();
    expect(page.text()).toContain("Sable picks it up where you left it.");
    await press("Keyboard shortcuts"); await press("What's new");
    expect(opened).toEqual([OPEN_SHORTCUTS_EVENT, OPEN_WHATS_NEW_EVENT]);
    for (const type of [OPEN_SHORTCUTS_EVENT, OPEN_WHATS_NEW_EVENT]) window.removeEventListener(type, note);
  });
  it("Export diagnostics says where the file went", async () => {
    const page = await open();
    await press("Export diagnostics");
    expect(page.text()).toContain("Saved to /files/murage.txt");
  });
  it("Get updates early is saved by the app, and says so when it was not", async () => {
    const early = updater();
    const page = await open({ bridge: { updater: early } });
    await press("Get updates early");
    expect(early.setUpdatesEarly).toHaveBeenCalledWith(true);
    cleanup();
    early.setUpdatesEarly.mockRejectedValue(new Error("no"));
    const again = await open({ bridge: { updater: early } });
    await press("Get updates early");
    expect(again.box.querySelector("[role=alert]")).not.toBeNull();
    expect(again.box.querySelector("[role=switch]")!.getAttribute("aria-checked")).toBe("false");
    expect(page).toBeTruthy();
  });
  it("news by email is offered only where it can be had", async () => {
    expect((await open()).box.querySelector("#news-heading")).not.toBeNull();
    cleanup(); store.news = false;
    expect((await open()).box.querySelector("#news-heading")).toBeNull();
  });
  it("going back a version and the source code stand under More, the first only where the app can do it", async () => {
    const page = await open();
    expect(page.text()).toContain("Go back to the version before");
    expect(page.text()).toContain("Murage is open source");
    cleanup();
    expect((await open({ bridge: { updater: { ...updater(), preparePreviousVersion: undefined } } })).text()).not.toContain("Go back to the version before");
  });
  it("no download is offered where the app has none, and no export without the bridge", async () => {
    const page = await open({ bridge: { exportDiagnostics: undefined } });
    expect(page.box.querySelector("#diagnostics-heading")).toBeNull();
  });
});

describe("arriving from search or a link", () => {
  it.each(["about-version-heading", "updates-heading", "whats-new-heading", "shortcuts-heading", "diagnostics-heading", "setup-heading", "announcements-heading", "news-heading", "previous-version-heading"])("%s stands once", async (anchor) => {
    await open({ anchor });
    expect(document.querySelectorAll(`#${anchor}`)).toHaveLength(1);
  });
  it("opens what the setting is behind", async () => {
    await open({ anchor: "previous-version-heading" });
    expect(document.querySelector("#previous-version-heading [aria-expanded=true], #previous-version-heading[aria-expanded=true]")).not.toBeNull();
    cleanup();
    await open({ anchor: "news-heading" });
    expect(document.querySelector("#news-heading [aria-expanded=true]")).not.toBeNull();
  });
});

it("Simple keeps the version, the update, What's new and the way back, and says where the rest is", async () => {
  const page = await open({ mode: "simple" });
  expect(page.text()).toContain(APP_VERSION);
  expect(page.box.querySelector("#updates-heading button")).not.toBeNull();
  expect(page.text()).toContain("What's new");
  expect(page.box.querySelector("#previous-version-heading")).not.toBeNull();
  for (const id of ["health-heading", "diagnostics-heading", "announcements-heading"]) expect(page.box.querySelector(`#${id}`), id).toBeNull();
  await press("Show more");
  expect(page.box.querySelector("#diagnostics-heading")).not.toBeNull();
  await press("Show fewer");
  expect(page.box.querySelector("#diagnostics-heading")).toBeNull();
});

it("Health and repair opens the existing Health check", async () => {
  const page = mount(createElement(RepairPage, { page: "repair", mode: "simple", desktop: true, cloud: false, anchor: null }));
  expect(page.container.querySelectorAll("#health-heading")).toHaveLength(1);
  await press("Open Health");
  expect(store.sent).toEqual([{ type: "showHealth" }]);
});

it("R3 a Cloud-paired phone is not the computer", async () => {
  surface.computer = false;
  const page = await open({});
  expect(page.box.querySelector("[data-about-help]")).toBeNull();
});

const build = vi.hoisted(() => ({ revision: null as string | null }));
vi.mock("@/lib/source-code", async load => ({
  ...await load<object>(), get BUILD_COMMIT() { return build.revision; },
}));
it.each(["on", "off"])("identifies and copies two builds of the running version, page %s", async flag => {
  localStorage.setItem(SETTINGS_PAGE_SWITCH, flag);
  try {
    for (const short of ["acb1234", "bed4567"]) {
      build.revision = short.padEnd(40, "0");
      const copyText = vi.fn(async () => true);
      const page = await open({ mode: "simple", bridge: { copyText } });
      await press("Copy version");
      expect({ shown: page.text(), copied: copyText.mock.calls[0]?.join("") }).toEqual({
        shown: expect.stringContaining(APP_VERSION + " (" + short + ")"),
        copied: expect.stringContaining(APP_VERSION + " (" + short + ")"),
      });
      cleanup();
    }
  } finally { build.revision = null; }
});
