// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
//
// About & help as a page (settings-page-2 DESIGN.md sections 2 and 6), through the page file the Settings shell mounts:
// who gets it, what the top says about the version, and that every action of today's page is still here.
import "@/lib/settings-copy";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, createElement } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OPEN_SHORTCUTS_EVENT, OPEN_WHATS_NEW_EVENT } from "@/lib/app-events";
import { SETTINGS_PAGE_SWITCH } from "@/lib/settings-new-pages";
import type { UpdaterState } from "@/lib/updater";
import { cleanup, installDOMHarness, mount } from "@/testing/dom-harness";
import { BackupCoordinator } from "../../../server/backup-coordinator";
import { removeTempDirSync } from "../../../server/testing/cleanup";
import { createBackupScheduleHost } from "../../../electron/backup-schedule-host.mjs";

const requireHost = createRequire(import.meta.url);
const { createUpdaterCoordinator } = requireHost("../../../electron/updater-coordinator.mjs");
const { prepareBackedUpInstall } = requireHost("../../../electron/preupgrade-continuation.mjs");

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
  it("shows rollback in Updates when the app can do it, and source code in More", async () => {
    const page = await open();
    const groups = [...page.box.querySelectorAll("section")];
    expect(groups.find(section => section.querySelector("h2")?.textContent === "Updates")?.textContent).toContain("Go back to the version before");
    expect(groups.find(section => section.querySelector("h2")?.textContent === "More")?.textContent).toContain("Murage is open source");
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
  expect(page.box.querySelector("#announcements-heading")).not.toBeNull();
  for (const id of ["health-heading", "diagnostics-heading"]) expect(page.box.querySelector(`#${id}`), id).toBeNull();
  await press("Show more");
  expect(page.box.querySelector("#diagnostics-heading")).not.toBeNull();
  await press("Show fewer");
  expect(page.box.querySelector("#diagnostics-heading")).toBeNull();
});

it("Health and repair opens the existing Health check", async () => {
  const page = mount(createElement(RepairPage, { page: "repair", mode: "simple", desktop: true, cloud: false, anchor: null }));
  expect(page.container.querySelectorAll("#health-heading")).toHaveLength(1);
  await press("Run");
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

it("offers the existing update check in the Updates group", async () => {
  const bridge = updater();
  const page = await open({ mode: "simple", bridge: { updater: bridge } });
  const updates = [...page.box.querySelectorAll("section")].find((section) => section.querySelector("h2")?.textContent === "Updates");
  const check = [...(updates?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "Check now");
  expect(check).toBeDefined();
  await act(async () => { check!.click(); });
  expect(bridge.check).toHaveBeenCalledTimes(1);
});

it("takes a waiting update to storage without starting an install", async () => {
  store.update = { status: "downloaded", version: "1.0.30", action: "backup-failed" };
  const bridge = updater();
  const page = await open({ mode: "simple", bridge: {
    updater: bridge, backupSchedule: { status: async () => ({ enabled: true, schedule: { preUpgrade: true } }) },
  } });
  expect(page.text()).toContain("backup");
  await press("Free up space");
  expect(store.sent).toEqual([{ type: "toggleAppSettings", open: true, section: "backups", anchor: "storage-heading" }]);
  expect(bridge.install).not.toHaveBeenCalled();
});

it("names the missing checked backup and gives retry the primary action", async () => {
  store.update = { status: "downloaded", version: "1.0.30", action: "backup-failed" };
  const bridge = updater();
  const page = await open({ mode: "simple", bridge: {
    updater: bridge, backupSchedule: { status: async () => ({ enabled: true, schedule: { preUpgrade: true } }) },
  } });
  const status = page.box.querySelector("#about-version-heading")!;
  expect([...status.querySelectorAll('button[data-kind="primary"]')].map(button => button.textContent))
    .toEqual(["Try the backup again"]);
  expect(status.textContent).toContain("The update needs a new checked backup.");
  await press("Try the backup again");
  expect(bridge.install).toHaveBeenCalledExactlyOnceWith(false);
  await press("Update without a backup");
  expect(bridge.install.mock.calls).toEqual([[false], [true]]);
});

it.each(["on return to About", "with About already open", "with the staged archive missing"])("never installs a failed backup retry after daily backups turn off (%s)", async entry => {
  const root = mkdtempSync(join(tmpdir(), "murage-about-update-"));
  const saved = new BackupCoordinator({ stateDirectory: join(root, "schedule") });
  const schedule = {
    enabled: true, preUpgrade: true, time: "09:00", timezone: "UTC", catchupMs: 86400000,
    maxBytes: 100000000, maxDurationMs: 60000,
    installationRef: "installation", destinationRef: "destination", recoveryRef: "recovery",
    selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" },
  };
  saved.configure(0, schedule);
  const backup = createBackupScheduleHost({
    coordinator: saved, installation: () => root, supported: () => true,
    readProtected: async () => undefined, assertUpgradeAllowed: async () => {},
  });
  try {
    const file = join(root, "update.zip"), bytes = Buffer.from("isolated update fixture");
    writeFileSync(file, bytes);
    const info = { version: "9.0.0", files: [{ url: "update.zip", sha512: createHash("sha512").update(bytes).digest("base64") }] };
    const quitAndInstall = vi.fn();
    const native = Object.assign(new EventEmitter(), {
      downloadedUpdateHelper: { cacheDir: root, file, versionInfo: info, fileInfo: { info: info.files[0] } },
      downloadUpdate: async () => { native.emit("update-downloaded", info); return [file]; },
      quitAndInstall,
    });
    const prepareNormal = vi.fn(async () => {});
    const bridge = createUpdaterCoordinator(native, (state: UpdaterState) => { store.update = state; }, {
      beforeInstall: (candidate: unknown, withoutBackup: unknown) => prepareBackedUpInstall(candidate, { backup, withoutBackup, prepareNormal }),
    });
    await bridge.download();
    await bridge.install(false);
    expect(store.update).toMatchObject({ status: "downloaded", version: info.version, action: "backup-failed" });
    const install = vi.fn(bridge.install);
    const openAbout = () => open({ mode: "simple", bridge: { updater: { ...bridge, install }, backupSchedule: backup } });
    const pressInstall = async (label: string, withoutBackup: boolean) => {
      await press(label);
      expect(install).toHaveBeenLastCalledWith(withoutBackup);
      await act(async () => { await install.mock.results.at(-1)!.value; });
    };
    if (entry !== "on return to About") await openAbout();
    await backup.configure(saved.status().revision, { ...schedule, enabled: false });
    if (entry === "on return to About") await openAbout();
    if (entry === "with the staged archive missing") renameSync(file, file + ".missing");

    const retry = buttons().find(button => button.textContent === "Try the backup again");
    if (entry !== "on return to About") expect(retry).toBeDefined();
    if (retry) await pressInstall("Try the backup again", false);
    expect(quitAndInstall).not.toHaveBeenCalled();
    expect(prepareNormal).not.toHaveBeenCalled();
    if (entry === "with the staged archive missing") {
      expect(store.update).toMatchObject({ status: "error" });
      return;
    }
    expect(store.update).toMatchObject({ status: "downloaded", action: "backup-failed" });

    cleanup();
    const page = await openAbout();
    expect(page.text()).toContain("Murage 9.0.0 is ready to install");
    expect(page.text()).toContain("Murage restarts and opens where you left off.");
    expect(buttons().map(button => button.textContent)).not.toContain("Try the backup again");
    await press("Backups & storage");
    expect(store.sent).toContainEqual({ type: "toggleAppSettings", open: true, section: "backups", anchor: "backups-heading" });
    await pressInstall("Update without a backup", true);
    expect(quitAndInstall).toHaveBeenCalledTimes(1);
    expect(prepareNormal).toHaveBeenCalledTimes(1);
  } finally { backup.stopPolling(); removeTempDirSync(root); }
});

it("opens the health check from the Check group on Repair", async () => {
  const page = mount(createElement(RepairPage, { page: "repair", mode: "simple", desktop: true, cloud: false, anchor: null }));
  const check = [...page.container.querySelectorAll("section")].find((section) => section.querySelector("h2")?.textContent === "Check");
  expect(check?.textContent).toContain("Health check");
  await press("Run");
  expect(store.sent).toEqual([{ type: "showHealth" }]);
});
